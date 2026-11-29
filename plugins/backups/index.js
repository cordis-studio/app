import { randomBytes } from 'node:crypto'
import { addAbortSignal } from 'node:stream'
import { createArchive, planArchive, readArchiveContents, readArchiveTree, validRestoreName, verifyArchiveSource } from './archive.js'

const folderName = '.cordiss-backups'
const backupName = /^cordiss-backup-[0-9]{8}T[0-9]{6}Z-[a-f0-9]{12}\.tar\.gz$/
const entryId = '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'
const routePermission = 'storage:access'
const statusByError = new Map([
  ['unauthenticated', 401], ['forbidden', 403], ['not_found', 404], ['invalid_input', 400],
  ['conflict', 409], ['unavailable', 503], ['backup_too_large', 413], ['backup_invalid_archive', 422],
])

function fail(code, status = statusByError.get(code)) {
  throw Object.assign(new Error(code), { code, status })
}

function namespaceFor(principal) {
  if (principal?.kind !== 'user' || principal.credential?.kind !== 'session' || typeof principal.id !== 'string') {
    fail('forbidden')
  }
  return 'user:' + principal.id
}

function permitted(principal, permission, namespace) {
  const values = principal.permissions
  if (!Array.isArray(values) && !(values instanceof Set)) return false
  return [...values].some(value => value === permission || value === permission + ':' + namespace)
}

function fileName() {
  const time = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '')
  return `cordiss-backup-${time}-${randomBytes(6).toString('hex')}.tar.gz`
}

const create = {
  title: '创建文件备份',
  description: '归档当前用户普通文件夹的内容并保存压缩包。',
  permission: routePermission,
  exposeToAi: false,
  readOnly: false,
  inputSchema: {
    type: 'object',
    properties: { parentId: { anyOf: [{ type: 'null' }, { type: 'string', pattern: entryId }] } },
    required: ['parentId'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: { taskId: { type: 'string', pattern: entryId } },
    required: ['taskId'],
    additionalProperties: false,
  },
}

const restore = {
  ...create,
  title: '恢复文件备份',
  description: '将当前用户的备份恢复到新文件夹，保留原有文件。',
  inputSchema: {
    type: 'object',
    properties: {
      archiveId: { type: 'string', pattern: entryId },
      destinationId: { anyOf: [{ type: 'null' }, { type: 'string', pattern: entryId }] },
      name: { type: 'string', minLength: 1, maxLength: 255 },
    },
    required: ['archiveId', 'destinationId', 'name'],
    additionalProperties: false,
  },
}

export function createBackupsPlugin({ origin, respond }) {
  if (typeof respond !== 'function') throw new TypeError('Backups require a host response factory')
  return {
    name: 'backups',
    inject: ['platformStorage', 'platformRoutes', 'platformActions', 'platformTasks'],
    apply(ctx) {
      const lifetime = new AbortController()
      let processing = false
      ctx.effect(() => () => lifetime.abort(), 'backup plugin lifetime')

      function storage(principal) {
        const namespace = namespaceFor(principal)
        const service = ctx.platformStorage
        return {
          list: parentId => service.list(principal, namespace, { parentId }),
          mkdir: name => service.mkdir(principal, namespace, { name }),
          read: id => service.read(principal, namespace, id),
          write: input => service.write(principal, namespace, input),
          writeTreeStream: input => service.writeTreeStream(principal, namespace, input),
          remove: id => service.remove(principal, namespace, id),
        }
      }

      async function backupFolder(storage, ensure = false) {
        const lookup = async () => (await storage.list(null)).find(entry => entry.name === folderName)
        let folder = await lookup()
        if (!folder && ensure) {
          try {
            folder = await storage.mkdir(folderName)
          } catch (error) {
            if (error?.code !== 'conflict') throw error
            folder = await lookup()
          }
        }
        if (folder && folder.kind !== 'directory') fail('conflict')
        return folder
      }

      async function artifacts(storage) {
        const folder = await backupFolder(storage)
        if (!folder) return []
        return (await storage.list(folder.id)).filter(entry => entry.kind === 'file' && backupName.test(entry.name))
          .map(({ id, name, size, updatedAt }) => ({ id, name, size, updatedAt }))
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      }

      async function artifact(storage, id) {
        const saved = (await artifacts(storage)).find(entry => entry.id === id)
        if (!saved) fail('not_found')
        return saved
      }

      async function readArtifact(access, saved) {
        const file = await access.read(saved.id)
        if (file.entry.name !== saved.name || file.entry.size !== saved.size || file.entry.updatedAt !== saved.updatedAt) {
          file.stream.destroy()
          fail('conflict')
        }
        return file.stream
      }

      function route(handle) {
        return async (request, context) => {
          try {
            if (request.url.includes('?')) fail('invalid_input')
            const access = storage(context.principal)
            return await handle(request, context, access)
          } catch (error) {
            const status = statusByError.get(error?.code)
            return respond(status ?? 500, { error: status ? error.code : 'internal_error' })
          }
        }
      }

      ctx.platformRoutes.register('archives', { permission: routePermission }, route(
        async (_request, _context, access) => ({ archives: await artifacts(access) }),
      ))

      ctx.platformRoutes.register('archives/:id/contents', { permission: routePermission }, route(
        async (request, { params, reauthorize }, access) => {
          const saved = await artifact(access, params.id)
          if (await reauthorize() !== true) fail('forbidden')
          const signal = AbortSignal.any([lifetime.signal, request.signal])
          signal.throwIfAborted()
          if (processing) fail('unavailable')
          processing = true
          try {
            const entries = await readArchiveContents(await readArtifact(access, saved), signal, reauthorize)
            if (await reauthorize() !== true) fail('forbidden')
            signal.throwIfAborted()
            return { entries }
          } finally {
            processing = false
          }
        },
      ))

      ctx.platformRoutes.register('archives/:id', { permission: routePermission }, route(async (request, { params }, access) => {
        const saved = await artifact(access, params.id)
        const stream = await readArtifact(access, saved)
        const signal = AbortSignal.any([lifetime.signal, request.signal])
        return respond(200, addAbortSignal(signal, stream), {
          'Content-Type': 'application/gzip',
          'Content-Length': saved.size,
          'Content-Disposition': `attachment; filename="${saved.name}"`,
          'X-Content-Type-Options': 'nosniff',
        })
      }))

      ctx.platformRoutes.register('archives/:id', { permission: routePermission, method: 'DELETE' }, route(
        async (request, { params, reauthorize }, access) => {
          if (!origin || request.headers.origin !== origin || await reauthorize() !== true) fail('forbidden')
          const saved = await artifact(access, params.id)
          await access.remove(saved.id)
          return respond(204)
        },
      ))

      ctx.platformActions.register('create', create, async ({ input, principal, reauthorize }) => {
        const namespace = namespaceFor(principal)
        if (!['storage:read', 'storage:write', 'tasks:start'].every(permission => permitted(principal, permission, namespace))) fail('forbidden')
        const access = storage(principal)
        const { parentId } = input
        const destination = await backupFolder(access)
        if (parentId !== null) {
          if (destination?.id === parentId) fail('invalid_input')
          try {
            await access.list(parentId)
          } catch (error) {
            if (['not_found', 'conflict', 'invalid_input'].includes(error?.code)) fail('invalid_input')
            throw error
          }
        }

        const taskId = await ctx.platformTasks.start(principal, {
          kind: 'backups.create',
          signal: lifetime.signal,
          async run({ signal, reportProgress }) {
            if (await reauthorize() !== true) fail('forbidden')
            // One bounded compression operation at a time keeps memory usage predictable.
            if (processing) fail('unavailable')
            processing = true
            try {
              await reportProgress({ phase: 'collecting' })
              const source = { list: access.list, parentId, excludedRoot: folderName, signal }
              const { entries, snapshots } = await planArchive(source)
              const folder = await backupFolder(access, true)
              const body = createArchive({ entries, read: access.read, reportProgress, signal, authorize: reauthorize,
                async beforeFinish() {
                  await verifyArchiveSource({ ...source, snapshots })
                  if (await reauthorize() !== true) fail('forbidden')
                  signal.throwIfAborted()
                  await reportProgress({ phase: 'saving' })
                } })
              try {
                const archive = await access.write({ parentId: folder.id, name: fileName(), body, signal })
                return { archiveId: archive.id, size: archive.size, entries: entries.length }
              } finally { body.destroy() }
            } finally {
              processing = false
            }
          },
        })
        return { taskId }
      })

      ctx.platformActions.register('restore', restore, async ({ input, principal, reauthorize }) => {
        const namespace = namespaceFor(principal)
        if (!['storage:read', 'storage:write', 'tasks:start'].every(permission => permitted(principal, permission, namespace))) fail('forbidden')
        const { archiveId, destinationId, name } = input
        if (!validRestoreName(name)) fail('invalid_input')
        const normalizedName = name.normalize('NFC')
        const access = storage(principal)
        let saved
        try {
          saved = await artifact(access, archiveId)
          if (destinationId !== null && (await backupFolder(access))?.id === destinationId) fail('invalid_input')
          const existing = await access.list(destinationId)
          if (existing.some(entry => entry.name === normalizedName)) fail('conflict')
        } catch (error) {
          if (error?.code === 'not_found') fail('backup_not_found', 404)
          if (error?.code === 'conflict') fail('backup_conflict', 409)
          if (error?.code === 'forbidden') fail('forbidden')
          if (error?.code === 'unavailable') fail('task_unavailable', 503)
          throw error
        }

        const taskId = await ctx.platformTasks.start(principal, {
          kind: 'backups.restore',
          signal: lifetime.signal,
          async run({ signal, reportProgress }) {
            if (await reauthorize() !== true) fail('forbidden')
            if (processing) fail('unavailable')
            processing = true
            try {
              await reportProgress({ phase: 'checking' })
              const input = await readArtifact(access, saved)
              let count = 0
              const items = (async function* () {
                for await (const item of readArchiveTree(input, signal, reauthorize)) { count++; yield item }
              })()
              try {
                if (await reauthorize() !== true) fail('forbidden')
                signal.throwIfAborted()
                await reportProgress({ phase: 'restoring', completed: 0 })
                const folder = await access.writeTreeStream({
                  parentId: destinationId, name: normalizedName, items, signal,
                  async onProgress(completed, total) {
                    if (total !== undefined && completed === total && await reauthorize() !== true) fail('forbidden')
                    await reportProgress({ phase: 'restoring', completed, ...(total !== undefined && { total }) })
                  },
                })
                return { folderId: folder.id, parentId: folder.parentId, name: folder.name, entries: count }
              } finally { input.destroy() }
            } finally {
              processing = false
            }
          },
        })
        return { taskId }
      })
    },
  }
}
