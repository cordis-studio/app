import { createHash, createHmac, randomBytes } from 'node:crypto'
import { CHUNK_BYTES } from './index-tree.js'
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
function validOwner(actor) {
  if (actor?.kind !== 'user' || actor.credential?.kind !== 'session') return false
  const permissions = new Set(actor.permissions)
  return requiredPermissions.every((p) => permissions.has(p))
}
const validDuration = (value) =>
  Number.isSafeInteger(value) && value > 0 && value <= 253402300799 - Date.now() / 1000
const validSize = (value) => Number.isSafeInteger(value) && value >= 0
const object = (value) => value && typeof value === 'object' && !Array.isArray(value)
const fields = (value, names) => object(value) && Object.keys(value).every((k) => names.includes(k))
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

async function* blocks(request, size, signal) {
  let total = 0,
    offset = 0
  let block = Buffer.alloc(Math.min(CHUNK_BYTES, size))
  try {
    for await (const input of request) {
      try {
        signal.throwIfAborted()
        if (input.byteLength > size - total) throw problem(400, 'size_mismatch')
        let pos = 0
        while (pos < input.byteLength) {
          const n = Math.min(input.byteLength - pos, block.length - offset)
          block.set(input.subarray(pos, pos + n), offset)
          pos += n
          offset += n
          total += n
          if (offset === block.length) {
            yield block
            block.fill(0)
            offset = 0
            block = Buffer.alloc(Math.min(CHUNK_BYTES, size - total))
          }
        }
      } finally {
        input.fill(0)
      }
    }
    if (total !== size) throw problem(400, 'size_mismatch')
  } finally {
    block.fill(0)
  }
}

export function installAgentUploads(ctx, { respond, verifyPrincipal, origin }) {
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
        }
        const [status, code] = error.status
          ? [error.status, error.code]
          : (codes[error.code] ?? (error.name === 'AbortError' ? [409, 'cancelled'] : [503, 'unavailable']))
        return respond(
          status,
          {
            error: code,
            ...(code === 'authorization_required' && { authorization_endpoint: url(context) + '/requests' }),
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
  register('requests', { ...json, public: true }, (req, c) => {
    const details = requestDetails(c.input)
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
    }
  })
  register('requests/:id/decision', { ...json, permission: 'private-vault:use' }, async (req, c) => {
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
      !fields(data, ['decision', 'expected_owner', 'duration_seconds', 'binding']) ||
      !validDuration(data.duration_seconds) ||
      !fields(data.binding, ['mailbox', 'proof', 'writer', 'binding']) ||
      !isObjectId(data.binding.mailbox)
    )
      throw problem(400, 'invalid_request')
    if (r.state !== 'pending' || r.pendingUntil <= Date.now()) throw problem(409, 'request_unavailable')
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
      scope: 'vault:upload',
      expires_at: r.expires,
      expires_in: Math.max(0, Math.ceil((r.expires - Date.now()) / 1000)),
      upload_endpoint: url(c) + '/files',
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
}
