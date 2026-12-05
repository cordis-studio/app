import { addAbortSignal } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { ServiceError } from './access.js'

const statuses = new Map([
  ['unauthenticated', 401],
  ['forbidden', 403],
  ['invalid_input', 400],
  ['not_found', 404],
  ['conflict', 409],
  ['quota_exceeded', 413],
  ['transfer_limit_exceeded', 413],
  ['payload_too_large', 413],
  ['size_mismatch', 400],
  ['aborted', 400],
  ['unavailable', 503],
  ['io_error', 500],
  ['length_required', 411],
  ['unsupported_media_type', 415],
])
const jsonOptions = { body: 'json', maxBodyBytes: 16 * 1024 }

function queryValues(request, fields = []) {
  const offset = request.url.indexOf('?')
  const query = new URLSearchParams(offset === -1 ? '' : request.url.slice(offset + 1))
  const data = Object.create(null)
  for (const [name, value] of query) {
    if (!fields.includes(name) || Object.hasOwn(data, name)) {
      throw new ServiceError('invalid_input')
    }
    data[name] = value
  }
  return data
}

function formValues(input, fields = []) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      !Object.keys(input).every(key => fields.includes(key))) {
    throw new ServiceError('invalid_input')
  }
  return input
}

function uploadSize(value) {
  if (value === undefined) return undefined
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new ServiceError('invalid_input')
  }
  return Number(value)
}

function receiveUpload({ request, lifecycle, reauthorize, principal, verifyPrincipal }, write) {
  const type = request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase()
  if (type !== 'application/octet-stream') throw new ServiceError('unsupported_media_type')
  const length = uploadSize(request.headers['content-length'])
  const declared = uploadSize(request.headers['x-upload-size'])
  const size = length ?? declared
  if (size === undefined) throw new ServiceError('length_required')
  if (length !== undefined && declared !== undefined && length !== declared) {
    throw new ServiceError('invalid_input')
  }
  if (typeof reauthorize !== 'function') throw new ServiceError('unavailable')

  return write({
    size,
    body: request,
    signal: AbortSignal.any([lifecycle, request.signal]),
    async refreshPrincipal() {
      if (await reauthorize() !== true) return null
      return verifyPrincipal(principal)
    },
  })
}

function namespaceFor(params) {
  return params.kind + ':' + params.namespaceId
}

function trashOwner({ principal, params, request }, allowApiKey = false) {
  queryValues(request)
  if (principal.kind !== 'user' || principal.id !== params.namespaceId ||
      !(principal.credential?.kind === 'session' || allowApiKey && principal.credential?.kind === 'api-key')) {
    throw new ServiceError('forbidden')
  }
  return 'user:' + principal.id
}

function trashMutation({ principal, request, origin, lifecycle, reauthorize, verifyPrincipal }) {
  if (!origin || request.headers.origin !== origin) throw new ServiceError('forbidden')
  if (typeof reauthorize !== 'function') throw new ServiceError('unavailable')
  return {
    signal: AbortSignal.any([lifecycle, request.signal]),
    async refreshPrincipal() {
      if (await reauthorize() !== true) return null
      return verifyPrincipal(principal)
    },
  }
}

export function createTransferCommitGuard({ principal, signal, reauthorize, verifyPrincipal, acquireLockedSession,
  credentialKind = 'session' }) {
  if (typeof reauthorize !== 'function' || typeof verifyPrincipal !== 'function' || !(signal instanceof AbortSignal) ||
      !['session', 'api-key'].includes(credentialKind)) {
    throw new ServiceError('unavailable')
  }
  return {
    signal,
    async refreshPrincipal() {
      if (await reauthorize() !== true) return null
      const current = await verifyPrincipal(principal)
      if (current && current.credential?.kind !== credentialKind) throw new ServiceError('forbidden')
      return current
    },
    async withCurrentPrincipal(useCurrent) {
      if (await reauthorize() !== true) throw new ServiceError('unauthenticated')
      if (typeof acquireLockedSession !== 'function') throw new ServiceError('unavailable')
      const deadline = performance.now() + 5000
      while (true) {
        if (signal.aborted) throw new ServiceError('aborted')
        let lease
        try {
          const result = acquireLockedSession(principal)
          if (result && typeof result.then === 'function') {
            // A broken asynchronous provider cannot publish. If it returns a
            // lease later, still release that lease to avoid leaking its lock.
            Promise.resolve(result).then(late => {
              try { late?.release?.() } catch { /* provider is unavailable */ }
            }, () => {})
            throw new ServiceError('unavailable')
          }
          if (!result || typeof result.release !== 'function') throw new ServiceError('unavailable')
          lease = result
          const current = lease.principal
          if (!current) throw new ServiceError('unauthenticated')
          if (current.kind !== 'user' || current.id !== principal.id ||
              current.credential?.kind !== credentialKind ||
              !Array.isArray(current.permissions) || !current.permissions.includes(storagePermission)) {
            throw new ServiceError('forbidden')
          }
          useCurrent(current)
          return
        } catch (error) {
          if (error?.code !== 'identity_lock_busy' || lease || performance.now() >= deadline) throw error
        } finally {
          if (lease) lease.release()
        }
        try {
          await delay(Math.min(25, Math.max(0, deadline - performance.now())), undefined, { signal })
        } catch {
          throw new ServiceError('aborted')
        }
      }
    },
  }
}

function transferMutation(context) {
  const mutation = trashMutation(context)
  return createTransferCommitGuard({ ...context, signal: mutation.signal })
}

function recoverableTrashMutation(context) {
  if (context.principal.credential?.kind !== 'api-key') return trashMutation(context)
  if (typeof context.acquireLockedApiKey !== 'function') throw new ServiceError('unavailable')
  return createTransferCommitGuard({ ...context, credentialKind: 'api-key',
    signal: AbortSignal.any([context.lifecycle, context.request.signal]),
    acquireLockedSession: context.acquireLockedApiKey })
}

// The original endpoint accepted a bodyless POST. Read the optional bounded
// JSON here because the host's JSON route parser requires a nonempty body.
async function transferSnapshotInput(request) {
  const limit = jsonOptions.maxBodyBytes
  const declared = uploadSize(request.headers['content-length'])
  if (declared > limit) throw new ServiceError('payload_too_large')
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    if (!(chunk instanceof Uint8Array)) throw new ServiceError('invalid_input')
    size += chunk.length
    if (size > limit) throw new ServiceError('payload_too_large')
    chunks.push(chunk)
  }
  if (size === 0) return {}
  const type = request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase()
  if (type !== 'application/json') throw new ServiceError('unsupported_media_type')
  let input
  try {
    input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)))
  } catch {
    throw new ServiceError('invalid_input')
  }
  return formValues(input, ['requiredPermissions'])
}

function filenameHeader(name) {
  const encoded = encodeURIComponent(name).replace(/['()*]/g, char =>
    '%' + char.charCodeAt(0).toString(16).toUpperCase(),
  )
  return "attachment; filename*=UTF-8''" + encoded
}

function createRoutesPlugin(name, service, routes, respond, verifyPrincipal, origin, acquireLockedSession, acquireLockedApiKey) {
  if (!service || typeof respond !== 'function') {
    throw new TypeError('A host-bound service and response factory are required')
  }
  return {
    name,
    inject: ['platformRoutes'],
    apply(ctx) {
      const controller = new AbortController()
      const lifecycle = controller.signal
      ctx.effect(() => () => controller.abort(), name + ' request lifecycle')
      for (const [path, options, handle] of routes) {
        ctx.platformRoutes.register(path, options, async (request, context) => {
          try {
            return await handle({ ...context, request, lifecycle, service, respond, verifyPrincipal, origin, acquireLockedSession, acquireLockedApiKey })
          } catch (error) {
            const status = error instanceof ServiceError ? statuses.get(error.code) : undefined
            return respond(status ?? 500, { error: status ? error.code : 'internal_error' })
          }
        })
      }
    },
  }
}

const storageScope = ':kind/:namespaceId'
const storagePermission = 'storage:access'
const storageRoutes = [
  [storageScope + '/entries', { method: 'GET', permission: storagePermission },
    ({ service, principal, params, request }) => {
      const { parentId } = queryValues(request, ['parentId'])
      return service.list(principal, namespaceFor(params), { parentId })
    }],
  [storageScope + '/entries', { method: 'POST', permission: storagePermission, ...jsonOptions },
    async ({ service, principal, params, request, input, respond }) => {
      queryValues(request)
      const form = formValues(input, ['parentId', 'name'])
      return respond(201, await service.mkdir(principal, namespaceFor(params), form))
    }],
  [storageScope + '/files', { method: 'POST', permission: storagePermission },
    async (context) => {
      const { service, principal, params, request, respond } = context
      const { parentId, name } = queryValues(request, ['parentId', 'name'])
      const entry = await receiveUpload(context, upload =>
        service.write(principal, namespaceFor(params), { parentId, name, ...upload }),
      )
      return respond(201, entry)
    }],
  [storageScope + '/entries/:id/content', { method: 'GET', permission: storagePermission },
    async ({ service, principal, params, request, respond, lifecycle }) => {
      queryValues(request)
      const { entry, stream } = await service.read(principal, namespaceFor(params), params.id)
      const signal = AbortSignal.any([lifecycle, request.signal])
      return respond(200, addAbortSignal(signal, stream), {
        'Content-Type': 'application/octet-stream',
        'Content-Length': entry.size,
        'Content-Disposition': filenameHeader(entry.name),
        'X-Content-Type-Options': 'nosniff',
      })
    }],
  [storageScope + '/entries/:id/content', { method: 'PUT', permission: storagePermission },
    async (context) => {
      const { service, principal, params, request, respond } = context
      queryValues(request)
      const entry = await receiveUpload(context, upload =>
        service.replace(principal, namespaceFor(params), params.id, upload),
      )
      return respond(200, entry)
    }],
  [storageScope + '/entries/:id', { method: 'PATCH', permission: storagePermission, ...jsonOptions },
    ({ service, principal, params, request, input }) => {
      queryValues(request)
      const form = formValues(input, ['parentId', 'name'])
      return service.move(principal, namespaceFor(params), params.id, form)
    }],
  [storageScope + '/entries/:id', { method: 'DELETE', permission: storagePermission },
    async ({ service, principal, params, request, respond }) => {
      queryValues(request)
      await service.remove(principal, namespaceFor(params), params.id)
      return respond(204)
    }],
  ['user/:namespaceId/transfer', { method: 'POST', permission: storagePermission, ...jsonOptions },
    async ({ service, principal, params, request, input, origin, lifecycle, reauthorize, verifyPrincipal }) => {
      if (principal.credential?.kind === 'session' && (!origin || request.headers.origin !== origin)) {
        throw new ServiceError('forbidden')
      }
      if (typeof reauthorize !== 'function') throw new ServiceError('unavailable')
      queryValues(request)
      const form = formValues(input, ['ids', 'parentId', 'mode'])
      const entries = await service.transfer(principal, 'user:' + params.namespaceId, {
        ...form,
        signal: AbortSignal.any([lifecycle, request.signal]),
        async refreshPrincipal() {
          if (await reauthorize() !== true) return null
          return verifyPrincipal(principal)
        },
      })
      return { entries }
    }],
  ['user/:namespaceId/entries/:id/transfer-snapshot', { method: 'POST', permission: storagePermission },
    async context => {
      const namespace = trashOwner(context)
      const options = transferMutation(context)
      const form = await transferSnapshotInput(context.request)
      if (form.requiredPermissions?.length && typeof context.acquireLockedSession !== 'function') {
        throw new ServiceError('unavailable')
      }
      const result = await context.service.createTransferSnapshot(context.principal, namespace, context.params.id, {
        ...options, ...form,
      })
      return context.respond(201, form.requiredPermissions?.length ? { ...result, authorization: 'locked-v1' } : result)
    }],
  ['user/:namespaceId/entries/:id/transfer-trash', { method: 'POST', permission: storagePermission, ...jsonOptions },
    async context => {
      const namespace = trashOwner(context)
      const options = transferMutation(context)
      const { snapshot } = formValues(context.input, ['snapshot'])
      if (typeof snapshot !== 'string') throw new ServiceError('invalid_input')
      const item = await context.service.trashTransferSnapshot(
        context.principal, namespace, context.params.id, snapshot, options,
      )
      return context.respond(201, item)
    }],
  ['user/:namespaceId/permanent-delete/prepare', { method: 'POST', permission: storagePermission, ...jsonOptions },
    async context => {
      const namespace = trashOwner(context)
      const options = transferMutation(context)
      if (typeof context.acquireLockedSession !== 'function') throw new ServiceError('unavailable')
      const { ids } = formValues(context.input, ['ids'])
      return context.service.preparePermanentDelete(context.principal, namespace, ids, options)
    }],
  ['user/:namespaceId/permanent-delete/commit', { method: 'POST', permission: storagePermission, ...jsonOptions },
    async context => {
      const namespace = trashOwner(context)
      const options = transferMutation(context)
      const { snapshot } = formValues(context.input, ['snapshot'])
      return context.service.commitPermanentDelete(context.principal, namespace, snapshot, options)
    }],
  ['user/:namespaceId/permanent-delete/cancel', { method: 'POST', permission: storagePermission, ...jsonOptions },
    async context => {
      const namespace = trashOwner(context)
      const options = trashMutation(context)
      const { snapshot } = formValues(context.input, ['snapshot'])
      return context.service.cancelPermanentDelete(context.principal, namespace, snapshot, options)
    }],
  ['user/:namespaceId/trash', { method: 'GET', permission: storagePermission },
    async context => ({ entries: await context.service.listTrash(context.principal, trashOwner(context, true)) })],
  ['user/:namespaceId/trash', { method: 'POST', permission: storagePermission, ...jsonOptions },
    async context => {
      const namespace = trashOwner(context, true)
      const options = recoverableTrashMutation(context)
      const form = formValues(context.input, ['id', 'ids'])
      if (Object.keys(form).length !== 1) throw new ServiceError('invalid_input')
      if (Object.hasOwn(form, 'ids')) {
        const entries = await context.service.moveManyToTrash(context.principal, namespace, form.ids, options)
        return context.respond(201, { entries })
      }
      const item = await context.service.moveToTrash(context.principal, namespace, form.id, options)
      return context.respond(201, item)
    }],
  ['user/:namespaceId/trash/empty/prepare', { method: 'POST', permission: storagePermission, ...jsonOptions },
    async context => {
      const namespace = trashOwner(context)
      const options = transferMutation(context)
      if (typeof context.acquireLockedSession !== 'function') throw new ServiceError('unavailable')
      formValues(context.input, [])
      return context.service.prepareEmptyTrash(context.principal, namespace, options)
    }],
  ['user/:namespaceId/trash/empty/page', { method: 'POST', permission: storagePermission, ...jsonOptions },
    async context => {
      const namespace = trashOwner(context)
      const options = transferMutation(context)
      const { snapshot, offset } = formValues(context.input, ['snapshot', 'offset'])
      return context.service.pageEmptyTrash(context.principal, namespace, snapshot, offset, options)
    }],
  ['user/:namespaceId/trash/empty/commit', { method: 'POST', permission: storagePermission, ...jsonOptions },
    async context => {
      const namespace = trashOwner(context)
      const options = transferMutation(context)
      const { snapshot } = formValues(context.input, ['snapshot'])
      return context.service.commitEmptyTrash(context.principal, namespace, snapshot, options)
    }],
  ['user/:namespaceId/trash/empty/cancel', { method: 'POST', permission: storagePermission, ...jsonOptions },
    async context => {
      const namespace = trashOwner(context)
      const options = transferMutation(context)
      const { snapshot } = formValues(context.input, ['snapshot'])
      return context.service.cancelEmptyTrash(context.principal, namespace, snapshot, options)
    }],
  ['user/:namespaceId/trash/restore', { method: 'POST', permission: storagePermission, ...jsonOptions },
    async context => {
      const namespace = trashOwner(context, true)
      const options = recoverableTrashMutation(context)
      const { ids } = formValues(context.input, ['ids'])
      return { entries: await context.service.restoreManyFromTrash(context.principal, namespace, ids, options) }
    }],
  ['user/:namespaceId/trash/:id/restore', { method: 'POST', permission: storagePermission, ...jsonOptions },
    context => {
      const namespace = trashOwner(context, true)
      const options = recoverableTrashMutation(context)
      const { name } = formValues(context.input, ['name'])
      return context.service.restoreTrash(context.principal, namespace, context.params.id, { ...options, name })
    }],
  ['user/:namespaceId/trash/:id', { method: 'DELETE', permission: storagePermission },
    async context => {
      const namespace = trashOwner(context)
      await context.service.purgeTrash(context.principal, namespace, context.params.id, transferMutation(context))
      return context.respond(204)
    }],
  [storageScope + '/quota', { method: 'GET', permission: storagePermission },
    ({ service, principal, params, request }) => {
      queryValues(request)
      return service.quota(principal, namespaceFor(params))
    }],
]

const tasksScope = ':kind/:namespaceId/items'
const tasksPermission = 'tasks:access'
const taskRoutes = [
  ['status', { method: 'GET', permission: 'tasks:read' },
    ({ service, principal, request }) => {
      const { id } = queryValues(request, ['id'])
      return service.get(principal, id)
    }],
  [tasksScope, { method: 'GET', permission: tasksPermission },
    ({ service, principal, params, request }) => {
      queryValues(request)
      return service.list(principal, namespaceFor(params))
    }],
  [tasksScope + '/:id', { method: 'GET', permission: tasksPermission },
    ({ service, principal, params, request }) => {
      queryValues(request)
      return service.get(principal, namespaceFor(params), params.id)
    }],
  [tasksScope + '/:id/cancel', { method: 'POST', permission: tasksPermission, ...jsonOptions },
    ({ service, principal, params, request, input }) => {
      queryValues(request)
      formValues(input)
      return service.cancel(principal, namespaceFor(params), params.id)
    }],
]

export function createStorageRoutesPlugin({ respond, storage, verifyPrincipal, origin, acquireLockedSession, acquireLockedApiKey }) {
  if (typeof verifyPrincipal !== 'function') throw new TypeError('The host principal verifier is required')
  if (acquireLockedSession !== undefined && typeof acquireLockedSession !== 'function') {
    throw new TypeError('The host locked session provider must be a function')
  }
  if (acquireLockedApiKey !== undefined && typeof acquireLockedApiKey !== 'function') {
    throw new TypeError('The host locked API key provider must be a function')
  }
  return createRoutesPlugin('platform-storage-routes', storage, storageRoutes, respond, verifyPrincipal, origin, acquireLockedSession, acquireLockedApiKey)
}

export function createTaskRoutesPlugin({ respond, tasks }) {
  return createRoutesPlugin('platform-task-routes', tasks, taskRoutes, respond)
}
