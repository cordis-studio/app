import { randomBytes, randomUUID } from 'node:crypto'
import { normalizeSftpFingerprint, normalizeSftpHost, SftpReadError } from './sftp-readonly.js'
import { loadSsh2 } from './sftp-dependencies.js'

const idSchema = { type: 'string', pattern: '^[a-z][a-z0-9-]{0,39}$' }
const revisionSchema = { type: 'integer', minimum: 0 }
const object = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false })
const fields = { id: idSchema, revision: revisionSchema, label: { type: 'string', minLength: 1, maxLength: 100 },
  host: { type: 'string', minLength: 1, maxLength: 253 }, port: { type: 'integer', minimum: 1, maximum: 65535 },
  username: { type: 'string', minLength: 1, maxLength: 128 }, fingerprint: { type: 'string', minLength: 1, maxLength: 60 } }
const detailsSchema = object({ ...fields, type: { const: 'sftp' }, publicKey: { type: 'string' }, enabled: { type: 'boolean' },
  policyStatus: { type: 'string', enum: ['active', 'unverified', 'expired'] } })

function checked(input) {
  if (!input || typeof input.label !== 'string' || !input.label.trim() || input.label.length > 100 || /[\p{Cc}\p{Cs}]/u.test(input.label) ||
      typeof input.username !== 'string' || !input.username.trim() || input.username.length > 128 || /[\s\p{Cc}\p{Cs}]/u.test(input.username) ||
      !Number.isInteger(input.port) || input.port < 1 || input.port > 65535) throw new SftpReadError('invalid_input', 400)
  return { label: input.label.trim(), host: normalizeSftpHost(input.host), port: input.port,
    username: input.username.trim(), fingerprint: normalizeSftpFingerprint(input.fingerprint) }
}

async function generateDedicatedKey() {
  const ssh2 = loadSsh2()
  // ssh2's generated key must be independently parseable and its private and
  // public halves must sign/verify before any state transaction can persist it.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const keys = ssh2.utils.generateKeyPairSync('ed25519')
      const privateKey = ssh2.utils.parseKey(keys.private), publicKey = ssh2.utils.parseKey(keys.public)
      if (privateKey instanceof Error || publicKey instanceof Error || privateKey.type !== 'ssh-ed25519' ||
          publicKey.type !== 'ssh-ed25519' || !privateKey.getPublicSSH().equals(publicKey.getPublicSSH())) continue
      const challenge = randomBytes(32), signature = privateKey.sign(challenge)
      if (Buffer.isBuffer(signature) && publicKey.verify(challenge, signature) === true) return keys
    } catch { /* Discard this pair; never persist an unusable or mismatched key. */ }
  }
  throw new SftpReadError('external_source_unavailable', 503)
}

export function sftpDetails(source) {
  return { id: source.id, revision: source.revision, type: 'sftp', label: source.label, host: source.host,
    port: source.port, username: source.username, fingerprint: source.fingerprint,
    publicKey: source.publicKey, enabled: source.enabled === true, policyStatus: source.enabled === true ? 'active' : 'unverified' }
}

function policyInput(source) {
  // Never pass a private key, a caller-provided principal, or an arbitrary path
  // to the trusted policy verifier. The verifier may read an operator-owned
  // local attestation; it does not require a new daemon.
  return Object.freeze({ id: source.id, host: source.host, port: source.port, username: source.username,
    fingerprint: source.fingerprint, publicKey: source.publicKey, subjects: Object.freeze([...source.subjects]) })
}

async function policyStamp(source, verifyPolicy, signal) {
  if (typeof verifyPolicy !== 'function') throw new SftpReadError('sftp_policy_unverified', 503)
  signal?.throwIfAborted()
  let result
  try { result = await verifyPolicy(policyInput(source), signal) }
  catch (error) {
    signal?.throwIfAborted()
    throw new SftpReadError(error?.code === 'sftp_policy_expired' ? 'sftp_policy_expired' : 'sftp_policy_unverified', 503)
  }
  signal?.throwIfAborted()
  if (!result || result.allowed !== true || typeof result.stamp !== 'string' || !/^[a-f0-9]{64}$/.test(result.stamp)) {
    throw new SftpReadError('sftp_policy_unverified', 503)
  }
  return result.stamp
}

export async function authorizeSftpSource(source, verifyPolicy, signal) {
  if (source?.type !== 'sftp' || source.enabled !== true || typeof source.policyStamp !== 'string') {
    throw new SftpReadError('sftp_policy_unverified', 503)
  }
  if (await policyStamp(source, verifyPolicy, signal) !== source.policyStamp) throw new SftpReadError('sftp_policy_unverified', 503)
  return true
}

export function registerSftpActions(ctx, { store, settings, locations, manager, getManaged, commitSourceChange, verifyPolicy, ensureDependencies }) {
  const requireManager = principal => { if (!manager(principal)) throw new SftpReadError('forbidden', 403) }
  const managed = (id, principal, root) => {
    const source = getManaged(id, principal, root)
    if (source.type !== 'sftp') throw new SftpReadError('invalid_input', 400)
    return source
  }
  const action = (name, title, inputSchema, outputSchema, handler, readOnly = false) => ctx.platformActions.register(name, {
    title, description: title, permission: 'plugins:develop', readOnly, exposeToAi: false, inputSchema, outputSchema,
  }, handler)

  action('sftp-details', '查看 SFTP 位置', object({ id: idSchema }), detailsSchema, async ({ input, principal, signal }) => {
    requireManager(principal)
    const source = managed(input.id, principal)
    let enabled = false, policyStatus = 'unverified'
    try { enabled = await authorizeSftpSource(source, verifyPolicy, signal); policyStatus = 'active' }
    catch (error) { signal?.throwIfAborted(); if (error?.code === 'sftp_policy_expired') policyStatus = 'expired' }
    return { ...sftpDetails(source), enabled, policyStatus }
  }, true)

  action('sftp-save-source', '保存 SFTP 位置', object(fields, ['label', 'host', 'port', 'username', 'fingerprint']), detailsSchema,
    async ({ input, principal, reauthorize }) => {
      requireManager(principal)
      const value = checked(input)
      if (typeof reauthorize !== 'function' || await reauthorize() !== true) throw new SftpReadError('forbidden', 403)
      let generated
      if (!input.id) { await ensureDependencies(); generated = await generateDedicatedKey() }
      const change = root => {
        const state = settings(root)
        const previous = input.id ? managed(input.id, principal, state) : undefined
        if (input.id && input.revision !== previous.revision || !input.id && input.revision !== undefined) throw new SftpReadError('external_source_conflict', 409)
        if (!previous && locations(state).length >= 128) throw new SftpReadError('invalid_input', 400)
        const keys = previous ? { public: previous.publicKey, private: previous.privateKey } : generated
        const next = { id: previous?.id ?? 'sftp-' + randomUUID().replaceAll('-', ''), type: 'sftp', ...value,
          subjects: previous?.subjects ?? [principal.id], publicKey: keys.public, privateKey: keys.private,
          revision: previous ? previous.revision + 1 : 0, enabled: false }
        state.sftpSources = (state.sftpSources ?? []).filter(source => source.id !== next.id)
        state.sftpSources.push(next)
        return sftpDetails(next)
      }
      return input.id ? commitSourceChange(input.id, change) : store.update(change)
    })

  action('sftp-activate', '启用 SFTP 位置', object({ id: idSchema, revision: revisionSchema }), detailsSchema,
    async ({ input, principal, reauthorize, signal }) => {
      requireManager(principal)
      const source = managed(input.id, principal)
      if (input.revision !== source.revision) throw new SftpReadError('external_source_conflict', 409)
      if (typeof reauthorize !== 'function' || await reauthorize() !== true) throw new SftpReadError('forbidden', 403)
      await ensureDependencies()
      const stamp = await policyStamp(source, verifyPolicy, signal)
      if (await reauthorize() !== true) throw new SftpReadError('forbidden', 403)
      return commitSourceChange(input.id, root => {
        const current = managed(input.id, principal, root)
        if (current.revision !== input.revision) throw new SftpReadError('external_source_conflict', 409)
        const next = { ...current, enabled: true, policyStamp: stamp, revision: current.revision + 1 }
        const state = settings(root)
        state.sftpSources = (state.sftpSources ?? []).filter(item => item.id !== next.id)
        state.sftpSources.push(next)
        return sftpDetails(next)
      })
    })
}
