import { createHash, createHmac, randomBytes } from 'node:crypto'
import { CHUNK_BYTES } from './index-tree.js'
import { blocks } from './agent-stream.js'
import { executeAgentMove, validateAgentMovePlan } from './agent-move.js'
import { derivedChunkId, fileKey, importMaster, mailboxFromProof, seal, decodeJson, unseal } from './crypto.js'
import { decodeBytes, isObjectId } from './protocol.js'
import {
  folderParts,
  readMailbox,
  uploadFilePrefix,
  uploadName,
  uploadRecord,
  writeMailbox,
} from './agent-inbox.js'

const base = '/v1/plugins/private-vault/agent'
const pendingMs = 10 * 60_000
const comparison = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const hash = (text) => createHash('sha256').update(text).digest('hex')
const secret = () => randomBytes(32).toString('base64url')
const rules = { requireHttps: true, allowLoopbackHttp: true }
const requiredPermissions = [
  'private-vault:use',
  'storage:read:plugin:private-vault',
  'storage:write:plugin:private-vault',
]
const movePermissions = ['storage:access', 'storage:read', 'storage:delete', ...requiredPermissions]
function validOwner(actor) {
  if (actor?.kind !== 'user' || actor.credential?.kind !== 'session') return false
  const permissions = new Set(actor.permissions)
  return requiredPermissions.every((p) => permissions.has(p))
}
function validMoveOwner(actor) {
  if (!validOwner(actor)) return false
  const permissions = new Set(actor.permissions)
  return movePermissions.every(p => permissions.has(p))
}
const validDuration = (value) =>
  Number.isSafeInteger(value) && value > 0 && value <= 253402300799 - Date.now() / 1000
const validSize = (value) => Number.isSafeInteger(value) && value >= 0
const object = (value) => value && typeof value === 'object' && !Array.isArray(value)
const fields = (value, names) => object(value) && Object.keys(value).every((k) => names.includes(k))
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
function problem(status, code) {
  return Object.assign(new Error(code), { status, code })
}

function requestDetails(input) {
  if (
    !fields(input, ['client', 'folder', 'name', 'size', 'ttl_seconds']) ||
    typeof input.client !== 'string' ||
    !input.client.trim() ||
    input.client.length > 100 ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(input.client) ||
    !validSize(input.size ?? 0) ||
    (input.ttl_seconds !== undefined && !validDuration(input.ttl_seconds))
  )
    throw problem(400, 'invalid_request')
  const parts = folderParts(input.folder ?? '/')
  for (const part of parts) uploadName(part)
  return {
    client: input.client,
    folder: '/' + parts.join('/'),
    name: input.name === undefined ? null : uploadName(input.name),
    size: input.size ?? null,
    requested_seconds: input.ttl_seconds ?? null,
  }
}

function moveRequestDetails(input) {
  if (!fields(input, ['client', 'folder', 'source_id', 'parent_id', 'size', 'ttl_seconds']) ||
      typeof input.source_id !== 'string' || !uuid.test(input.source_id) ||
      !(input.parent_id === null || typeof input.parent_id === 'string' && uuid.test(input.parent_id))) {
    throw problem(400, 'invalid_request')
  }
  return { ...requestDetails({ client: input.client, folder: input.folder, size: input.size,
    ttl_seconds: input.ttl_seconds }), kind: 'move',
    source: { id: input.source_id, parentId: input.parent_id } }
}

export function installAgentUploads(ctx, { respond, verifyPrincipal, origin, moveBackend }) {
  const requests = new Map(),
    devices = new Map(),
    tokens = new Map()
  const processKey = randomBytes(32)
  const lifetime = new AbortController()
  let bytesPerSecond = 1024 ** 2
  const makeToken = (device) => 'vu_' + createHmac('sha256', processKey).update(device).digest('base64url')
  const active = (r) => r.state === 'approved' && Date.now() < r.expires && performance.now() < r.deadline
  function destroyGrant(r, reason) {
    r.state = reason
    r.stop?.abort()
    r.writer = null
    r.principal = null
    r.plan = null
    r.entries = null
    r.finished.clear()
    tokens.delete(r.tokenHash)
  }
  function prune() {
    for (const [id, r] of requests) {
      if (r.state === 'approved' && !active(r)) {
        // The admitted request owns its writer and cancellation signal. Expiry
        // closes admission without cancelling that request or extending the grant.
        tokens.delete(r.tokenHash)
        r.state = 'expired'
        r.writer = null
        r.plan = null
        r.entries = null
        r.finished.clear()
      }
      if (r.inFlight.size) continue
      if (r.state === 'expired' || (Date.now() >= r.pendingUntil && r.state !== 'approved')) {
        requests.delete(id)
        devices.delete(r.deviceHash)
        tokens.delete(r.tokenHash)
      } else if (Date.now() >= r.pendingUntil) devices.delete(r.deviceHash)
    }
  }
  const timer = setInterval(prune, 30_000)
  timer.unref()
  ctx.effect(() => () => {
    clearInterval(timer)
    lifetime.abort()
    for (const r of requests.values()) destroyGrant(r, 'revoked')
    requests.clear()
    devices.clear()
    tokens.clear()
    processKey.fill(0)
  })
  function url(context) {
    return context.trustedOrigin + base
  }
  function register(path, options, run) {
    ctx.platformRoutes.register('agent/' + path, { ...rules, ...options }, async (req, context) => {
      try {
        if (context.trustedOrigin !== origin) throw problem(403, 'untrusted_origin')
        if (
          req.headersDistinct.origin?.length &&
          (req.headersDistinct.origin.length !== 1 || req.headers.origin !== origin)
        )
          throw problem(403, 'untrusted_origin')
        prune()
        return await run(req, context)
      } catch (error) {
        const codes = {
          conflict: [409, 'conflict'],
          quota_exceeded: [507, 'capacity'],
          capacity: [507, 'capacity'],
          limit: [507, 'capacity'],
          invalid_name: [400, 'invalid_name'],
          invalid_folder: [400, 'invalid_folder'],
          forbidden: [403, 'authorization_revoked'],
          unauthenticated: [403, 'authorization_revoked'],
          aborted: [409, 'cancelled'],
          authorization_revoked: [403, 'authorization_revoked'],
          invalid_source: [400, 'invalid_source'],
          invalid_plan: [400, 'invalid_plan'],
          not_found: [404, 'source_missing'],
          changed: [409, 'source_changed'],
          source_retained: [409, 'source_retained'],
          outcome_unknown: [503, 'move_outcome_unknown'],
        }
        const [status, code] = error.status
          ? [error.status, error.code]
          : (codes[error.code] ?? (error.name === 'AbortError' ? [409, 'cancelled'] : [503, 'unavailable']))
        return respond(
          status,
          {
            error: code,
            ...(code === 'authorization_required' && { authorization_endpoint: url(context) +
              (req.url?.split('?')[0].endsWith('/moves') ? '/move-requests' : '/requests') }),
          },
          {
            ...(status === 401 && { 'WWW-Authenticate': 'Bearer realm="CordisS vault upload"' }),
            ...(req.method === 'PUT' && { Connection: 'close' }),
          },
        )
      }
    })
  }
  const json = { method: 'POST', body: 'json', maxBodyBytes: 32_768 }
  function createRequest(req, c, details) {
    let pending = 0
    for (const r of requests.values()) if (r.state === 'pending' && r.address === req.remoteAddress) pending++
    if (pending >= 32 || requests.size >= 1024) throw problem(429, 'too_many_requests')
    const id = randomBytes(32).toString('hex'),
      device = 'vd_' + secret()
    const code = Array.from(randomBytes(8), (b) => comparison[b % comparison.length]).join('')
    const r = {
      id,
      ...details,
      user_code: code.slice(0, 4) + '-' + code.slice(4),
      deviceHash: hash(device),
      tokenHash: hash(makeToken(device)),
      address: req.remoteAddress,
      state: 'pending',
      inFlight: new Set(),
      finished: new Map(),
      recommended:
        details.requested_seconds ??
        Math.max(1800, Math.ceil(((details.size / bytesPerSecond) * 1.25 + 120) / 60) * 60),
      pendingUntil: Date.now() + pendingMs,
    }
    requests.set(id, r)
    devices.set(r.deviceHash, r)
    return respond(201, {
      device_code: device,
      user_code: r.user_code,
      verification_uri: c.trustedOrigin + '/app/plugins/private-vault/authorize/' + id,
      token_endpoint: url(c) + '/token',
      expires_in: pendingMs / 1000,
      interval: 2,
    })
  }
  register('requests', { ...json, public: true }, (req, c) =>
    createRequest(req, c, { ...requestDetails(c.input), kind: 'upload' }))
  register('move-requests', { ...json, public: true }, (req, c) => {
    if (!moveBackend) throw problem(503, 'unavailable')
    return createRequest(req, c, moveRequestDetails(c.input))
  })
  function ownerRequest(c, req, mutation) {
    if (
      !validOwner(c.principal) ||
      (mutation && (req.headers.origin !== origin || req.headersDistinct.origin?.length !== 1))
    )
      throw problem(403, 'forbidden')
    const r = requests.get(c.params.id)
    if (!r || (r.owner && r.owner !== c.principal.id)) throw problem(404, 'request_unavailable')
    return r
  }
  register('requests/:id', { method: 'GET', permission: 'private-vault:use' }, (req, c) => {
    const r = ownerRequest(c, req, false)
    return {
      client: r.client,
      folder: r.folder,
      name: r.name,
      size: r.size,
      user_code: r.user_code,
      state: r.state === 'expired' && r.inFlight.size ? 'draining' : r.state,
      recommended_seconds: r.recommended,
      expires_at: r.expires ?? r.pendingUntil,
      ...(r.kind === 'move' && { kind: 'move', source: r.source, requested_seconds: r.requested_seconds }),
    }
  })
  register('requests/:id/source', { method: 'GET', permission: 'private-vault:use' }, async (req, c) => {
    const r = ownerRequest(c, req, false)
    if (r.kind !== 'move' || r.state !== 'pending' || !moveBackend || !validMoveOwner(c.principal) ||
        !(await c.reauthorize())) throw problem(403, 'forbidden')
    const storage = moveBackend.storage, principal = c.principal, scope = 'user:' + principal.id
    const root = await storage.entry(principal, scope, r.source.id)
    if (root.parentId !== r.source.parentId) throw problem(409, 'source_changed')
    const parts = [root.name], ancestors = new Set([root.id])
    for (let parent = root.parentId; parent !== null;) {
      if (ancestors.has(parent)) throw problem(409, 'source_changed')
      ancestors.add(parent)
      if (!(await c.reauthorize())) throw problem(403, 'forbidden')
      const entry = await storage.entry(principal, scope, parent)
      if (entry.kind !== 'directory') throw problem(409, 'source_changed')
      parts.unshift(entry.name)
      parent = entry.parentId
    }
    const entries = [root], seen = new Set([root.id])
    let bytes = Buffer.byteLength(JSON.stringify(root))
    for (let offset = 0; offset < entries.length; offset++) {
      if (!(await c.reauthorize())) throw problem(403, 'forbidden')
      const entry = entries[offset]
      if (entry.kind !== 'directory') continue
      for (const child of await storage.list(principal, scope, { parentId: entry.id })) {
        if (seen.has(child.id)) throw problem(409, 'source_changed')
        seen.add(child.id)
        bytes += Buffer.byteLength(JSON.stringify(child))
        if (bytes > 2 * 1024 * 1024) throw problem(413, 'source_too_large')
        entries.push(child)
      }
    }
    return { path: '/' + parts.join('/'), entries }
  })
  register('requests/:id/decision', { ...json, maxBodyBytes: 4 * 1024 * 1024, permission: 'private-vault:use' }, async (req, c) => {
    const r = ownerRequest(c, req, true),
      data = c.input
    if (!object(data) || data.expected_owner !== c.principal.id) throw problem(403, 'forbidden')
    if (data.decision === 'deny' || data.decision === 'revoke') {
      if (
        !fields(data, ['decision', 'expected_owner']) ||
        !(
          (r.state === 'pending' && data.decision === 'deny') ||
          (r.owner === c.principal.id && data.decision === 'revoke')
        )
      )
        throw problem(409, 'request_unavailable')
      r.owner = c.principal.id
      destroyGrant(r, data.decision === 'deny' ? 'denied' : 'revoked')
      return { state: r.state }
    }
    if (
      data.decision !== 'allow' ||
      !fields(data, r.kind === 'move'
        ? ['decision', 'expected_owner', 'duration_seconds', 'binding', 'source_entries']
        : ['decision', 'expected_owner', 'duration_seconds', 'binding']) ||
      !validDuration(data.duration_seconds) ||
      !fields(data.binding, r.kind === 'move'
        ? ['mailbox', 'proof', 'writer', 'binding', 'indexId', 'expected', 'index', 'files']
        : ['mailbox', 'proof', 'writer', 'binding']) ||
      !isObjectId(data.binding.mailbox)
    )
      throw problem(400, 'invalid_request')
    if (r.state !== 'pending' || r.pendingUntil <= Date.now()) throw problem(409, 'request_unavailable')
    if (r.kind === 'move') {
      if (!moveBackend || !validMoveOwner(c.principal) || !Array.isArray(data.source_entries) ||
          data.source_entries[0]?.id !== r.source.id || data.source_entries[0]?.parentId !== r.source.parentId) {
        throw problem(403, 'forbidden')
      }
      validateAgentMovePlan(data.source_entries, data.binding)
    }
    let raw, proof
    try {
      proof = decodeBytes(data.binding.proof, 32)
      if (proof.length !== 32 || (await mailboxFromProof(proof)) !== data.binding.mailbox) throw Error()
      raw = decodeBytes(data.binding.writer, 32)
      if (raw.length !== 32 || decodeBytes(data.binding.binding, 16_384).length < 29) throw Error()
    } catch {
      raw?.fill(0)
      throw problem(400, 'invalid_binding')
    } finally {
      proof?.fill(0)
    }
    let writer
    try {
      writer = await importMaster(raw)
    } finally {
      raw.fill(0)
    }
    if (!(await c.reauthorize())) throw problem(403, 'forbidden')
    if (r.state !== 'pending' || r.pendingUntil <= Date.now()) throw problem(409, 'request_unavailable')
    r.owner = c.principal.id
    r.principal = c.principal
    r.mailbox = data.binding.mailbox
    r.binding = data.binding.binding
    if (r.kind === 'move') {
      const { writer: _writer, proof: _proof, ...plan } = data.binding
      r.plan = structuredClone(plan)
      r.entries = structuredClone(data.source_entries)
    }
    r.stop = new AbortController()
    r.writer = writer
    r.state = 'approved'
    r.expires = Date.now() + data.duration_seconds * 1000
    r.deadline = performance.now() + data.duration_seconds * 1000
    tokens.set(r.tokenHash, r)
    return { state: r.state, expires_at: r.expires }
  })
  register('token', { method: 'POST', public: true, bearer: true }, (req, c) => {
    const device = req.bearerToken
    const r = typeof device === 'string' ? devices.get(hash(device)) : null
    if (!r || r.pendingUntil <= Date.now()) throw problem(410, 'authorization_request_expired')
    if (r.state === 'pending')
      return respond(202, { status: 'authorization_pending', interval: 2 }, { 'Retry-After': '2' })
    if (!active(r)) throw problem(403, r.state === 'denied' ? 'access_denied' : 'authorization_required')
    return {
      access_token: makeToken(device),
      token_type: 'Bearer',
      scope: r.kind === 'move' ? 'vault:move' : 'vault:upload',
      expires_at: r.expires,
      expires_in: Math.max(0, Math.ceil((r.expires - Date.now()) / 1000)),
      ...(r.kind === 'move' ? { move_endpoint: url(c) + '/moves' } : { upload_endpoint: url(c) + '/files' }),
    }
  })
  register('revoke', { method: 'POST', public: true, bearer: true }, (req) => {
    if (typeof req.bearerToken !== 'string') throw problem(401, 'authorization_required')
    const digest = hash(req.bearerToken)
    const r = tokens.get(digest) ?? devices.get(digest)
    if (r) {
      destroyGrant(r, 'revoked')
      devices.delete(r.deviceHash)
      if (!r.inFlight.size) requests.delete(r.id)
    }
    return { revoked: true }
  })
  register('files/:uploadId', { method: 'PUT', public: true, bearer: true }, async (req, c) => {
    const r = typeof req.bearerToken === 'string' ? tokens.get(hash(req.bearerToken)) : null
    if (!r || !active(r)) throw problem(401, 'authorization_required')
    if (r.kind !== 'upload') throw problem(403, 'forbidden')
    const principal = r.principal,
      writer = r.writer
    if (!validOwner(await verifyPrincipal(principal))) {
      destroyGrant(r, 'revoked')
      throw problem(403, 'authorization_revoked')
    }
    const key = c.params.uploadId
    if (!/^[0-9a-f]{32}$/.test(key)) throw problem(400, 'invalid_upload_id')
    let name
    try {
      if (req.headersDistinct['x-upload-name']?.length !== 1) throw Error()
      name = uploadName(decodeURIComponent(req.headers['x-upload-name']))
    } catch {
      throw problem(400, 'invalid_name')
    }
    const length = req.headers['content-length'],
      declared = req.headers['x-upload-size']
    if (
      (declared && req.headersDistinct['x-upload-size'].length !== 1) ||
      (length && declared && length !== declared)
    )
      throw problem(400, 'size_mismatch')
    const text = length ?? declared
    if (text === undefined) throw problem(411, 'size_required')
    const size = Number(text)
    if (!/^(0|[1-9]\d*)$/.test(text) || !validSize(size)) throw problem(400, 'invalid_size')
    if (r.inFlight.has(key)) throw problem(409, 'upload_in_progress')
    if (r.inFlight.size >= 8) throw problem(429, 'too_many_uploads')
    if (!active(r)) throw problem(401, 'authorization_required')
    r.inFlight.add(key) // Atomic admission. From here only this fixed file and byte count may drain.
    const signal = AbortSignal.any([lifetime.signal, r.stop.signal, c.signal])
    const fileId =
      uploadFilePrefix +
      createHmac('sha256', processKey)
        .update(r.id + key)
        .digest('hex')
        .slice(0, 48)
    const receipt = { uploaded: true, upload_id: key, name, bytes: size, folder: r.folder }
    const signature = hash(JSON.stringify([name, size]))
    let transaction
    const started = performance.now()
    const provider = ctx.platformVaultStorage
    try {
      // Keep the acknowledgement until expiry even if the owner later deletes
      // the file. A retry must not recreate a deliberately removed file.
      if (r.finished.has(key)) {
        if (r.finished.get(key) !== signature) throw problem(409, 'upload_id_conflict')
        return respond(200, { ...receipt, replayed: true }, { Connection: 'close' })
      }
      const store = await provider.open({ ownerId: r.owner, principal, signal })
      const previous = await store.get(fileId)
      if (previous) {
        const record = decodeJson(previous.data)
        if (record.grant !== r.id) throw problem(409, 'upload_id_conflict')
        const plain = await unseal(
          await fileKey(writer, fileId),
          decodeBytes(record.meta),
          'agent-upload-entry',
          r.mailbox,
          r.id,
          fileId,
        )
        let entry
        try {
          entry = decodeJson(plain)
        } finally {
          plain.fill(0)
        }
        if (entry.size !== size || entry.name !== name) throw problem(409, 'upload_id_conflict')
        return respond(200, { ...receipt, replayed: true }, { Connection: 'close' })
      }
      transaction = await store.begin()
      const chunkKey = await fileKey(writer, fileId)
      let ordinal = 0
      for await (const block of blocks(req, size, signal)) {
        const id = await derivedChunkId(writer, fileId, ordinal)
        const data = await seal(chunkKey, block, 'chunk', fileId, id, ordinal, block.byteLength, size)
        await store.stage({ transaction, id, data })
        ordinal++
      }
      const entry = { id: fileId, name, size, modifiedAt: Date.now() }
      await store.stage({
        transaction,
        id: fileId,
        data: await uploadRecord(writer, r.id, r.mailbox, r.binding, entry),
      })
      for (let attempt = 0; ; attempt++) {
        const head = await store.get(r.mailbox)
        const ids = head ? readMailbox(head.data) : []
        signal.throwIfAborted()
        if (!validOwner(await verifyPrincipal(principal))) throw problem(403, 'authorization_revoked')
        try {
          await store.commit({
            transaction,
            id: r.mailbox,
            expected: head?.version ?? null,
            data: writeMailbox([...ids, fileId]),
          })
          transaction = null
          break
        } catch (e) {
          if (e.code !== 'conflict' || attempt >= 7) throw e
        }
      }
      const elapsed = (performance.now() - started) / 1000
      if (active(r)) r.finished.set(key, signature)
      if (size >= CHUNK_BYTES && elapsed > 0) bytesPerSecond = Math.max(1, (bytesPerSecond + size / elapsed) / 2)
      return respond(201, receipt)
    } finally {
      r.inFlight.delete(key)
      if (transaction) {
        try {
          await (await provider.open({ ownerId: r.owner, principal })).abort(transaction)
        } catch {
          /* Staged objects expire at the storage layer. */
        }
      }
      prune()
    }
  })
  register('moves', { method: 'POST', public: true, bearer: true }, async (req) => {
    const r = typeof req.bearerToken === 'string' ? tokens.get(hash(req.bearerToken)) : null
    if (!r || !active(r)) throw problem(401, 'authorization_required')
    if (r.kind !== 'move' || !moveBackend) throw problem(403, 'forbidden')
    if (r.moveReceipt) return respond(200, { ...r.moveReceipt, replayed: true })
    if (r.inFlight.size) throw problem(409, 'move_in_progress')
    const principal = r.principal, writer = r.writer, plan = r.plan, entries = r.entries
    if (!validMoveOwner(await verifyPrincipal(principal))) {
      destroyGrant(r, 'revoked')
      throw problem(403, 'authorization_revoked')
    }
    if (!active(r)) throw problem(401, 'authorization_required')
    if (r.moveReceipt) return respond(200, { ...r.moveReceipt, replayed: true })
    if (r.inFlight.size) throw problem(409, 'move_in_progress')
    r.inFlight.add('move')
    const job = new AbortController()
    const signal = AbortSignal.any([lifetime.signal, r.stop.signal, job.signal])
    try {
      const result = await executeAgentMove({ entries, plan, grant: r.id, writer, principal,
        storage: moveBackend.storage, guard: moveBackend.guard(principal, signal),
        provider: ctx.platformVaultStorage, signal })
      if (active(r)) r.moveReceipt = result
      return respond(201, result)
    } finally {
      job.abort()
      r.inFlight.delete('move')
      prune()
    }
  })
}
