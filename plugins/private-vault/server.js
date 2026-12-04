import { Buffer } from 'node:buffer'
import { installAgentUploads } from './agent-uploads.js'
import { ACTION_PERMISSION, MAX_OBJECT_BYTES, MAX_REMOVE_IDS, ROOT_ID, isObjectId } from './protocol.js'

const maxEncodedBytes = Math.ceil((MAX_OBJECT_BYTES * 4) / 3)
const opaqueToken = /^[A-Za-z0-9_-]{1,128}$/
const storageVersion = /^[!-~]{1,256}$/
const base64url = /^[A-Za-z0-9_-]+$/
const storeErrors = new Map([
  ['forbidden', 'forbidden'],
  ['conflict', 'conflict'],
  ['not_found', 'conflict'],
  ['capacity', 'capacity'],
  ['unavailable', 'unavailable'],
])

// Only these codes cross the capability boundary. Provider exceptions otherwise stay private.
export class VaultStoreError extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}

class VaultRequestError extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}

function invalid() {
  return new VaultRequestError('invalid_request')
}

function isOwnerId(ownerId) {
  return typeof ownerId === 'string' && ownerId.length > 0 && ownerId.length <= 256
}

function validStore(storage) {
  return storage?.version === 1 && typeof storage.open === 'function'
}

function checkFields(value, fields) {
  if (Object.keys(value).some(key => !fields.includes(key))) throw invalid()
}

function readId(id, allowRoot = false) {
  if (allowRoot && id === ROOT_ID) return id
  if (!isObjectId(id)) throw invalid()
  return id
}

function readToken(value, format = opaqueToken) {
  if (typeof value !== 'string' || !format.test(value)) throw invalid()
  return value
}

function readBytes(data) {
  if (typeof data !== 'string') throw invalid()
  if (data.length > maxEncodedBytes) throw new VaultRequestError('body_too_large')
  if (!base64url.test(data)) throw invalid()

  const bytes = Buffer.from(data, 'base64url')
  if (bytes.byteLength > MAX_OBJECT_BYTES) throw new VaultRequestError('body_too_large')
  if (bytes.toString('base64url') !== data) throw invalid()
  return bytes
}

function readRemovals(value) {
  if (!Array.isArray(value) || value.length > MAX_REMOVE_IDS) throw invalid()
  const remove = value.map(id => readId(id))
  if (new Set(remove).size !== remove.length) throw invalid()
  return remove
}

function readOperation(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid()
  switch (body.op) {
    case 'get':
      checkFields(body, ['op', 'id'])
      return { op: 'get', id: readId(body.id, true) }
    case 'begin':
      checkFields(body, ['op'])
      return { op: 'begin' }
    case 'stage':
      checkFields(body, ['op', 'transaction', 'id', 'data'])
      return {
        op: 'stage',
        transaction: readToken(body.transaction),
        id: readId(body.id),
        data: readBytes(body.data),
      }
    case 'stage-remove': {
      checkFields(body, ['op', 'transaction', 'remove'])
      const remove = readRemovals(body.remove)
      if (!remove.length) throw invalid()
      return { op: 'stage-remove', transaction: readToken(body.transaction), remove }
    }
    case 'commit': {
      checkFields(body, ['op', 'transaction', 'id', 'expected', 'data', 'remove'])
      const id = readId(body.id, true)
      const remove = Object.hasOwn(body, 'remove') ? readRemovals(body.remove) : []
      if (remove.includes(id)) throw invalid()
      return {
        op: 'commit',
        transaction: readToken(body.transaction),
        id,
        expected: body.expected === null ? null : readToken(body.expected, storageVersion),
        data: readBytes(body.data),
        remove,
      }
    }
    case 'abort':
      checkFields(body, ['op', 'transaction'])
      return { op: 'abort', transaction: readToken(body.transaction) }
    default:
      throw invalid()
  }
}

function outputToken(value, format = opaqueToken) {
  if (typeof value !== 'string' || !format.test(value)) {
    throw new VaultStoreError('unavailable')
  }
  return value
}

/** Run one operation using only the platform-authenticated principal. */
async function executeVaultOperation(storage, principal, body, signal) {
  const ownerId = principal.id
  if (!isOwnerId(ownerId)) throw new VaultRequestError('forbidden')
  const { op, ...options } = readOperation(body)
  if (!validStore(storage) || signal?.aborted) throw new VaultStoreError('unavailable')
  const store = await storage.open({ ownerId, principal, signal })
  if (!store || signal?.aborted) throw new VaultStoreError('unavailable')

  switch (op) {
    case 'get': {
      const object = await store.get(options.id)
      if (object === null) return { object: null }
      if (!(object?.data instanceof Uint8Array) ||
          object.data.byteLength === 0 || object.data.byteLength > MAX_OBJECT_BYTES) {
        throw new VaultStoreError('unavailable')
      }
      return { data: Buffer.from(object.data).toString('base64url'), version: outputToken(object.version, storageVersion) }
    }
    case 'begin':
      return { transaction: outputToken(await store.begin()) }
    case 'stage':
      await store.stage(options)
      return {}
    case 'stage-remove':
      if (typeof store.stageRemove !== 'function') throw new VaultStoreError('unavailable')
      await store.stageRemove(options)
      return {}
    case 'commit':
      return { version: outputToken(await store.commit(options), storageVersion) }
    case 'abort':
      await store.abort(options.transaction)
      return {}
  }
}

const actionDescriptor = {
  permission: ACTION_PERMISSION,
  exposeToAi: false,
  readOnly: false,
  title: '私密空间',
  description: '读写当前账户的加密对象。',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['op'],
    properties: {
      op: { type: 'string', enum: ['get', 'begin', 'stage', 'stage-remove', 'commit', 'abort'] },
      transaction: { type: 'string' },
      id: { type: 'string' },
      expected: { type: ['string', 'null'] },
      data: { type: 'string' },
      remove: { type: 'array', maxItems: MAX_REMOVE_IDS, items: { type: 'string' } },
    },
  },
  outputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      data: { type: 'string' },
      version: { type: 'string' },
      transaction: { type: 'string' },
      object: { type: 'null' },
      error: { type: 'string' },
    },
  },
}

export function createVaultActionHandler(storage, { signal: lifetimeSignal } = {}) {
  return async ({ input, principal, signal: requestSignal }) => {
    if (principal?.kind !== 'user' || principal.credential?.kind !== 'session') return { error: 'forbidden' }
    const signal = lifetimeSignal && requestSignal
      ? AbortSignal.any([lifetimeSignal, requestSignal])
      : lifetimeSignal ?? requestSignal
    try {
      const result = await executeVaultOperation(storage, principal, input, signal)
      return signal?.aborted ? { error: 'unavailable' } : result
    } catch (error) {
      return { error: error instanceof VaultRequestError ? error.code : storeErrors.get(error?.code) ?? 'unavailable' }
    }
  }
}

export default {
  name: 'private-vault',
  inject: ['platformActions', 'platformRoutes', 'platformVaultStorage'],
  apply(ctx, config = {}) {
    const storage = ctx.platformVaultStorage
    if (!validStore(storage)) throw new Error('Private vault requires platformVaultStorage v1')

    const controller = new AbortController()
    ctx.effect(() => () => controller.abort(), 'private vault request lifetime')
    const handler = createVaultActionHandler(storage, { signal: controller.signal })
    if (config?.agentUploads) installAgentUploads(ctx, config.agentUploads)
    ctx.platformActions.register('objects', actionDescriptor, handler)
    ctx.platformRoutes.register('objects', {
      method: 'POST',
      permission: ACTION_PERMISSION,
      body: 'json',
      maxBodyBytes: 3 * 1024 * 1024,
    }, (_request, context) => {
      if (!Object.hasOwn(context.input ?? {}, 'expectedPrincipalId')) return handler(context)
      const { expectedPrincipalId, ...input } = context.input
      if (!isOwnerId(expectedPrincipalId) || expectedPrincipalId !== context.principal?.id) return { error: 'forbidden' }
      return handler({ ...context, input })
    })
  },
}
