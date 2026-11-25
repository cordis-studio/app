import { proxyError } from './proxy-source.js'

const issuer = 'proxy-services'
const download = 'proxy-subscription'
const connect = 'proxy-connect'
const types = [download, connect]
const linkToken = /^p-[A-Za-z0-9_-]{43}$/
const basicPassword = /^[A-Za-z0-9_-]{43}$/

function matches(credential, type, grant) {
  return credential?.type === type && credential.issuer === issuer &&
    credential.id === grant.id && credential.resourceId === grant.id && credential.subjectId === grant.accountId
}

function input(type, grant) {
  return { type, id: grant.id, resourceId: grant.id, subjectId: grant.accountId, name: grant.label }
}

function unavailable() {
  return proxyError('engine_unavailable', 503)
}

export function createProxyCredentialAdapter(credentials) {
  if (!credentials) return null

  function activeUser(accountId) {
    const subject = credentials.subject(accountId)
    return subject?.id === accountId && subject.kind === 'user' ? subject : null
  }

  function active(type, grant) {
    const credential = credentials.get(type, grant.id)
    return matches(credential, type, grant) && credential.disabled === false && credential.revokedAt === null &&
      (credential.expiresAt === null || credential.expiresAt > Date.now()) && Boolean(activeUser(grant.accountId))
  }

  function reveal(type, grant) {
    if (!active(type, grant)) return null
    const token = credentials.reveal(type, grant.id)
    const format = type === download ? linkToken : basicPassword
    return typeof token === 'string' && format.test(token) ? token : null
  }

  function selectedRows(grant, allowMissing = false) {
    return types.flatMap(type => {
      const credential = credentials.get(type, grant.id)
      if (!credential && allowMissing) return []
      if (!matches(credential, type, grant)) throw proxyError('forbidden', 403)
      return [{ type, id: grant.id }]
    })
  }

  function adopt(grants) {
    if (!grants.length) return
    const createdAt = Date.now()
    const legacy = grants.flatMap(grant => {
      if (!linkToken.test(grant.token) || !basicPassword.test(grant.password)) throw unavailable()
      return [
        { ...input(download, grant), createdAt, token: grant.token },
        { ...input(connect, grant), createdAt, token: grant.password },
      ]
    })
    // The core reserves the original credential IDs even when the record has been revoked.
    credentials.adoptLegacy(legacy)
  }

  function issue(grant) {
    const startedAt = Date.now()
    const rows = types.map(type => input(type, grant))
    credentials.issueBatch(rows)
    recordLifecycle(rows, 'issue', startedAt)
  }

  function rotate(grant) {
    const startedAt = Date.now()
    const rows = selectedRows(grant)
    credentials.rotateBatch(rows)
    recordLifecycle(rows, 'rotate', startedAt)
  }

  function revoke(grant) {
    const startedAt = Date.now()
    const rows = selectedRows(grant, true)
    if (!rows.length) return
    credentials.revokeBatch(rows)
    recordLifecycle(rows, 'revoke', startedAt)
  }

  function resolveLink(token) {
    if (typeof token !== 'string' || !linkToken.test(token)) return null
    const resolved = credentials.resolve(download, token)
    const grant = { id: resolved?.id, accountId: resolved?.subject?.id }
    if (resolved?.subject?.kind !== 'user' || !grant.id || !grant.accountId || !matches(resolved, download, grant)) return null
    return grant
  }

  function verifyConnection(grant, password) {
    if (typeof password !== 'string' || !basicPassword.test(password)) return false
    const resolved = credentials.resolve(connect, password, { id: grant.id, resourceId: grant.id })
    return matches(resolved, connect, grant) && resolved.subject?.kind === 'user' && resolved.subject.id === grant.accountId
  }

  function record(type, id, operation, startedAt) {
    credentials.recordUsage(type, id, {
      operation, status: 200, durationMs: Math.max(0, Date.now() - startedAt),
    })
  }

  function recordLifecycle(rows, operation, startedAt) {
    for (const { type, id } of rows) {
      try { record(type, id, operation, startedAt) } catch { /* The authority transaction has already committed. */ }
    }
  }

  return Object.freeze({
    adopt, issue, rotate, revoke, activeUser, resolveLink, verifyConnection,
    canDownload: grant => active(download, grant) && active(connect, grant),
    canConnect: grant => active(connect, grant),
    revealLink: grant => reveal(download, grant),
    revealPassword: grant => reveal(connect, grant),
    recordDownload: (grant, startedAt = Date.now()) => record(download, grant.id, 'download', startedAt),
    recordConnection: (grant, startedAt = Date.now()) => record(connect, grant.id, 'connect', startedAt),
  })
}
