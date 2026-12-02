import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { Readable } from 'node:stream'
import { createGoogleThumbnailTransport, googleThumbnailUrl, readRaster } from './image-proxy.js'
import { avatarImageDimensions } from './avatar-image.js'
import { projectGoogleAbout } from './quota.js'
import { rasterMime, thumbnailByteLimit } from './image-types.js'
import { transferLength } from './transfer-response.js'
import { permitsTrustedTransport } from '@cordiss/plugin-sdk/server'

const idPattern = /^[A-Za-z0-9_-]{1,256}$/
const scopeRead = 'https://www.googleapis.com/auth/drive.readonly'
const scopeFile = 'https://www.googleapis.com/auth/drive.file'
const tokenUrl = 'https://oauth2.googleapis.com/token'
const apiRoot = 'https://www.googleapis.com/drive/v3/'
const folderType = 'application/vnd.google-apps.folder'
const maxJson = 2 * 1024 * 1024
const hash = value => createHash('sha256').update(value).digest('hex')
const secret = value => typeof value === 'string' && value.length > 0 && value.length <= 8192 && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))
const obj = value => value !== null && typeof value === 'object' && !Array.isArray(value)
function waitFor(promise, signal) {
  if (!signal) return promise
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    if (signal.aborted) return abort()
    signal.addEventListener('abort', abort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}
function safeName(value) { return typeof value === 'string' && value.trim().length > 0 && Buffer.byteLength(value) <= 255 && !/[\p{Cc}\p{Cs}]/u.test(value) }
async function rateLimited(response) {
  if (response.status !== 403 || !response.body) return false
  const maximum = 64 * 1024
  if (Number(response.headers.get('content-length')) > maximum) { await response.body.cancel(); return false }
  const chunks = []; let size = 0
  try {
    for await (const chunk of response.body) {
      size += chunk.byteLength
      if (size > maximum) return false
      chunks.push(chunk)
    }
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
    return Array.isArray(value?.error?.errors) && value.error.errors.some(item =>
      ['rateLimitExceeded', 'userRateLimitExceeded'].includes(item?.reason))
  } catch { return false }
}

async function parseResult(response) {
  if (!response.ok) {
    const limited = await rateLimited(response)
    await response.body?.cancel().catch(() => {})
    const code = limited ? 'upstream_unavailable' : response.status === 401 ? 'credentials_unavailable' : response.status === 403 ? 'forbidden' :
      response.status === 404 ? 'not_found' : response.status === 429 || response.status >= 500 ? 'upstream_unavailable' : 'unavailable'
    throw Object.assign(new Error('provider_unavailable'), { code })
  }
  return response
}
async function json(response) {
  await parseResult(response)
  if (Number(response.headers.get('content-length')) > maxJson) { await response.body?.cancel().catch(() => {}); throw new Error('response_too_large') }
  const chunks = []; let size = 0
  for await (const chunk of response.body ?? []) { size += chunk.byteLength; if (size > maxJson) throw new Error('response_too_large'); chunks.push(chunk) }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
}
function sourceView(source) {
  return { id: source.id, label: source.label, type: 'google-drive', clientId: source.google.clientId,
    hasClientSecret: Boolean(source.google.clientSecret), connected: Boolean(source.google.refreshToken), revision: source.revision }
}
function callbackOrigin(origin) {
  const url = new URL(origin)
  if (url.username || url.password || url.origin !== origin) throw new Error('invalid_origin')
  if (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && url.protocol === 'http:') {
    return `http://127.0.0.1:${url.port || '80'}`
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.origin !== origin) throw new Error('invalid_origin')
  return url.origin
}
export function encodeGoogleSegment(entry) {
  if (!idPattern.test(entry.id ?? '') || !safeName(entry.name)) throw new Error('invalid_entry')
  return 'gd-' + Buffer.from(JSON.stringify([entry.id, entry.name])).toString('base64url')
}
export function decodeGoogleSegment(segment) {
  if (typeof segment !== 'string' || !/^gd-[A-Za-z0-9_-]{1,1020}$/.test(segment)) throw new Error('invalid_input')
  let value
  try { value = JSON.parse(Buffer.from(segment.slice(3), 'base64url').toString('utf8')) } catch { throw new Error('invalid_input') }
  if (!Array.isArray(value) || value.length !== 2 || !idPattern.test(value[0] ?? '') || !safeName(value[1])) throw new Error('invalid_input')
  return { id: value[0], name: value[1] }
}

export function projectGoogleEntry(entry) {
  if (!idPattern.test(entry?.id ?? '') || !safeName(entry?.name) || typeof entry?.mimeType !== 'string') return null
  const size = /^\d+$/.test(entry.size ?? '') && Number.isSafeInteger(Number(entry.size)) ? Number(entry.size) : null
  const kind = entry.mimeType === folderType ? 'directory' : 'file'
  // Native Google documents are exported, so their stored size is not the
  // size of the downloaded PDF. An unknown size may still have a usable
  // Content-Length when the user requests the file.
  const native = entry.mimeType.startsWith('application/vnd.google-apps.')
  const download = kind === 'file' && entry.mimeType !== 'application/vnd.google-apps.shortcut' &&
    entry.capabilities?.canDownload === true
  let thumbnail = false
  if (kind === 'file' && entry.mimeType !== 'application/vnd.google-apps.shortcut' && typeof entry.thumbnailLink === 'string') {
    try { googleThumbnailUrl(entry.thumbnailLink); thumbnail = true } catch { /* Unsupported hosts use the file icon. */ }
  }
  const version = /^\d{1,32}$/.test(entry.version ?? '') && /^\d{1,32}$/.test(entry.thumbnailVersion ?? '') ?
    entry.version + ':' + entry.thumbnailVersion : null
  const preview = download && Boolean(rasterMime(entry.mimeType))
  return { id: entry.id, name: entry.name, pathSegment: encodeGoogleSegment(entry), kind, size,
    updatedAt: Number.isFinite(Date.parse(entry.modifiedTime)) ? entry.modifiedTime : null,
    ...(thumbnail && version && { cacheId: entry.id, cacheVersion: version }),
    capabilities: { download, thumbnail, preview } }
}

export function registerGoogleDrive(ctx, { store, locations, visible, manager, fetcher, thumbnailTransport = createGoogleThumbnailTransport(), respond, googleCallbackOrigin, lifecycle, commitSourceChange }) {
  const refreshes = new Map()
  let callbackBase
  try { callbackBase = callbackOrigin(googleCallbackOrigin) } catch { /* Existing connections remain usable without a callback. */ }
  const callback = callbackBase && callbackBase + '/v1/plugins/external-storage/google/callback'
  const fail = (code, status = 400) => { throw Object.assign(new Error(code), { code, status }) }
  function allowedTransport(trustedOrigin, trustedTransport) {
    if (!callbackBase || !permitsTrustedTransport(trustedOrigin, trustedTransport, { allowLoopbackHttp: true })) return false
    const expected = new URL(callbackBase), actual = new URL(trustedOrigin)
    if (expected.protocol !== actual.protocol) return false
    if (expected.protocol === 'https:') return expected.origin === actual.origin
    return ['localhost', '127.0.0.1', '[::1]'].includes(actual.hostname) && expected.port === actual.port
  }
  function requireAuthorizationTransport(trustedOrigin, trustedTransport) {
    if (!callback) fail('external_source_unavailable', 503)
    const expected = new URL(callbackBase)
    if (trustedTransport === 'https' && expected.protocol !== 'https:' ||
        trustedTransport === 'loopback-development' && expected.protocol !== 'http:') fail('external_source_unavailable', 503)
    if (!allowedTransport(trustedOrigin, trustedTransport)) fail('forbidden', 403)
  }
  ctx.platformRoutes.register('google/capabilities', { permission: 'plugins:develop' }, (_request, { principal, trustedOrigin, trustedTransport }) => {
    if (!manager(principal)) return respond(403, { error: 'forbidden' })
    return { authorizationAvailable: allowedTransport(trustedOrigin, trustedTransport) }
  })
  const currentSource = (id, principal) => {
    const source = locations().find(item => item.id === id && item.type === 'google-drive' && visible(principal, item))
    if (!source) fail('external_source_not_found', 404)
    return source
  }
  const requestJson = async (url, options) => json(await fetcher(url, { ...options, redirect: 'error' }))
  async function token(source, signal) {
    signal?.throwIfAborted()
    const current = locations().find(item => item.id === source.id && item.type === 'google-drive')
    if (!current || current.google.grantId !== source.google.grantId || !current.google.refreshToken) fail('credentials_unavailable', 503)
    if (current.google.accessToken && current.google.expiresAt > Date.now() + 60000) return current.google.accessToken
    const key = source.id + ':' + source.google.grantId
    if (!refreshes.has(key)) {
      const pending = (async () => {
        let response
        try { response = await fetcher(tokenUrl, { method: 'POST', redirect: 'error', signal: AbortSignal.any([lifecycle.signal, AbortSignal.timeout(20000)]),
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams({
            grant_type: 'refresh_token', client_id: current.google.clientId, refresh_token: current.google.refreshToken,
            ...(current.google.clientSecret && { client_secret: current.google.clientSecret }),
          }) }) } catch {
          if (lifecycle.signal.aborted) throw new Error('aborted')
          throw Object.assign(new Error('provider_unavailable'), { code: 'upstream_unavailable' })
        }
        if ([400, 401].includes(response.status)) { await response.body?.cancel(); fail('credentials_unavailable', 503) }
        const value = await json(response)
        if (!secret(value.access_token) || String(value.token_type ?? '').toLowerCase() !== 'bearer' || !Number.isFinite(value.expires_in) || value.expires_in <= 0 || value.expires_in > 86400) throw new Error('invalid_token')
        store.update(root => {
          const target = root.overrides?.find(item => item.id === current.id && item.type === 'google-drive')
          if (!target || target.google.grantId !== current.google.grantId) fail('external_source_conflict', 409)
          target.google.accessToken = value.access_token; target.google.expiresAt = Date.now() + value.expires_in * 1000
        })
        return value.access_token
      })().finally(() => refreshes.delete(key))
      // A waiter can abort before it observes this shared refresh; keep the
      // original promise and its errors while marking a later rejection handled.
      void pending.catch(() => {})
      refreshes.set(key, pending)
    }
    signal?.throwIfAborted()
    return waitFor(refreshes.get(key), signal)
  }
  function cleanFlows(root) {
    if (root.version === undefined) root.version = 1
    if (root.version !== 1) throw new Error('invalid_state')
    root.googleFlows ??= []
    root.googleFlows = root.googleFlows.filter(flow => flow.expiresAt > Date.now())
    if (!Array.isArray(root.overrides)) root.overrides = []
    if (!Array.isArray(root.removed)) root.removed = []
  }
  const string = (max = 2048) => ({ type: 'string', minLength: 1, maxLength: max })
  const shape = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false })
  const detailsSchema = shape({ id: string(40), label: string(100), type: { const: 'google-drive' }, clientId: string(256),
    hasClientSecret: { type: 'boolean' }, connected: { type: 'boolean' }, revision: { type: 'integer', minimum: 0 } })
  ctx.platformActions.register('google-details', { title: '查看 Google Drive 位置', description: '读取位置设置，不返回 OAuth 密钥。',
    permission: 'plugins:develop', exposeToAi: false, readOnly: true, inputSchema: shape({ id: string(40) }), outputSchema: detailsSchema },
  ({ principal, input }) => { if (!manager(principal)) fail('forbidden', 403); return sourceView(currentSource(input.id, principal)) })
  ctx.platformActions.register('google-update', { title: '更新 Google Drive 位置', description: '更新位置名称，不变更授权。',
    permission: 'plugins:develop', exposeToAi: false, readOnly: false,
    inputSchema: shape({ id: string(40), revision: { type: 'integer', minimum: 0 }, label: string(100) }), outputSchema: detailsSchema },
  async ({ principal, input, reauthorize }) => {
    if (!manager(principal) || !await reauthorize()) fail('forbidden', 403)
    if (!safeName(input.label)) fail('invalid_input')
    return store.update(root => {
      const source = root.overrides?.find(item => item.id === input.id && item.type === 'google-drive' && item.subjects?.includes(principal.id))
      if (!source || source.revision !== input.revision) fail('external_source_conflict', 409)
      source.label = input.label.trim(); source.revision++
      return sourceView(source)
    })
  })
  ctx.platformActions.register('google-start', { title: '连接 Google Drive', description: '为当前账户启动 Google Drive 授权。',
    permission: 'plugins:develop', exposeToAi: false, readOnly: false, requireHttps: true, allowLoopbackHttp: true,
    inputSchema: shape({ label: string(100), clientId: string(256), clientSecret: { type: 'string', maxLength: 1024 },
      id: string(40), revision: { type: 'integer', minimum: 0 } }, ['label', 'clientId']),
    outputSchema: shape({ flowId: string(64), authorizationUrl: string(4096) }) }, async ({ principal, input, reauthorize, trustedOrigin, trustedTransport }) => {
    if (!manager(principal) || !await reauthorize()) fail('forbidden', 403)
    requireAuthorizationTransport(trustedOrigin, trustedTransport)
    if (!safeName(input.label) || !/^[A-Za-z0-9._-]+\.apps\.googleusercontent\.com$/.test(input.clientId) ||
        input.clientSecret && !secret(input.clientSecret)) fail('invalid_input')
    const previous = input.id ? currentSource(input.id, principal) : null
    if (previous && input.revision !== previous.revision || !previous && input.revision !== undefined) fail('external_source_conflict', 409)
    const verifier = randomBytes(48).toString('base64url'), state = randomBytes(32).toString('base64url'), flowId = randomBytes(32).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    store.update(root => {
      cleanFlows(root)
      if (root.googleFlows.length >= 20 || root.googleFlows.filter(flow => flow.ownerId === principal.id).length >= 4) fail('unavailable', 503)
      root.googleFlows.push({ stateHash: hash(state), flowHash: hash(flowId), ownerId: principal.id, verifier,
        label: input.label.trim(), clientId: input.clientId,
        clientSecret: input.clientSecret || (previous?.google?.clientId === input.clientId ? previous.google.clientSecret : '') || '',
        previousId: previous?.id ?? null, previousRevision: previous?.revision ?? null, status: 'waiting', expiresAt: Date.now() + 10 * 60 * 1000 })
    })
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth')
    for (const [key, value] of Object.entries({ response_type: 'code', client_id: input.clientId, redirect_uri: callback,
      scope: `${scopeRead} ${scopeFile}`, access_type: 'offline', prompt: 'consent', state, code_challenge: challenge, code_challenge_method: 'S256' })) url.searchParams.set(key, value)
    return { flowId, authorizationUrl: url.href }
  })
  ctx.platformRoutes.register('google/callback', { public: true, requireHttps: true, allowLoopbackHttp: true }, (request, { trustedOrigin, trustedTransport } = {}) => {
    if (!callback) return respond(503, { error: 'external_source_unavailable' })
    if (!allowedTransport(trustedOrigin, trustedTransport)) return respond(403, { error: 'forbidden' })
    try {
      const params = new URL(request.url, 'http://localhost').searchParams, state = params.get('state'), code = params.get('code'), error = params.get('error')
      if (!/^[A-Za-z0-9_-]{43}$/.test(state ?? '') || params.getAll('state').length !== 1 ||
          Boolean(code) === Boolean(error) || code && !secret(code)) fail('invalid_input')
      store.update(root => {
        cleanFlows(root)
        const flow = root.googleFlows.find(item => same(item.stateHash, hash(state)) && item.status === 'waiting')
        if (!flow) fail('not_found', 404)
        flow.status = error ? 'denied' : 'received'
        if (code) flow.code = code
      })
      const html = '<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><script>history.replaceState(null,"",location.pathname)</script><p>请返回 CordisS。</p>'
      return respond(200, Buffer.from(html), { 'content-type': 'text/html; charset=utf-8' })
    } catch { return respond(400, { error: 'invalid_callback' }) }
  })
  ctx.platformActions.register('google-finish', { title: '完成 Google Drive 连接', description: '完成当前账户的云盘授权。',
    permission: 'plugins:develop', exposeToAi: false, readOnly: false, requireHttps: true, allowLoopbackHttp: true, inputSchema: shape({ flowId: string(64) }),
    outputSchema: shape({ status: { enum: ['waiting', 'connected', 'denied'] }, source: detailsSchema }, ['status']) },
  async ({ principal, input, reauthorize, signal, trustedOrigin, trustedTransport }) => {
    if (!manager(principal) || !await reauthorize()) fail('forbidden', 403)
    requireAuthorizationTransport(trustedOrigin, trustedTransport)
    const snapshot = store.read().googleFlows?.find(item => same(item.flowHash, hash(input.flowId)) && item.ownerId === principal.id && item.expiresAt > Date.now())
    if (!snapshot) fail('not_found', 404)
    if (snapshot.status === 'waiting' || snapshot.status === 'exchanging') return { status: 'waiting' }
    if (snapshot.status === 'denied') return { status: 'denied' }
    let claimed
    store.update(root => {
      cleanFlows(root)
      const flow = root.googleFlows.find(item => same(item.flowHash, hash(input.flowId)) && item.ownerId === principal.id)
      if (!flow) fail('not_found', 404)
      if (flow.status === 'waiting' || flow.status === 'exchanging') { claimed = { status: 'waiting' }; return }
      if (flow.status === 'denied') { claimed = { status: 'denied' }; return }
      if (flow.status !== 'received') fail('unavailable', 503)
      claimed = { ...flow }; flow.status = 'exchanging'; delete flow.code
    })
    if (claimed.status !== 'received') return { status: claimed.status }
    try {
      const response = await requestJson(tokenUrl, { method: 'POST', signal: AbortSignal.any([lifecycle.signal, signal, AbortSignal.timeout(20000)].filter(Boolean)),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams({
          grant_type: 'authorization_code', code: claimed.code, code_verifier: claimed.verifier, client_id: claimed.clientId,
          redirect_uri: callback, ...(claimed.clientSecret && { client_secret: claimed.clientSecret }),
        }) })
      const granted = new Set(String(response.scope ?? '').split(/\s+/))
      if (!secret(response.access_token) || String(response.token_type ?? '').toLowerCase() !== 'bearer' || !Number.isFinite(response.expires_in) || response.expires_in <= 0 || response.expires_in > 86400 ||
          !granted.has(scopeRead) || !granted.has(scopeFile)) fail('credentials_unavailable', 403)
      if (!await reauthorize()) fail('forbidden', 403)
      const change = root => {
        cleanFlows(root)
        const flow = root.googleFlows.find(item => item.flowHash === claimed.flowHash && item.ownerId === principal.id && item.status === 'exchanging')
        if (!flow) fail('not_found', 404)
        const previous = claimed.previousId ? root.overrides.find(item => item.id === claimed.previousId && item.type === 'google-drive') : null
        if (claimed.previousId && (!previous || previous.revision !== claimed.previousRevision || !previous.subjects.includes(principal.id))) fail('external_source_conflict', 409)
        // A reconnect can select a different Google account. Never attach the
        // old account's refresh token to a newly authorized access token.
        const refreshToken = response.refresh_token
        if (!secret(refreshToken)) fail('credentials_unavailable', 403)
        const source = { id: previous?.id ?? 'gdrive-' + randomUUID().replaceAll('-', ''), type: 'google-drive', label: claimed.label,
          subjects: previous?.subjects ?? [principal.id], revision: (previous?.revision ?? 0) + 1,
          google: { clientId: claimed.clientId, clientSecret: claimed.clientSecret, refreshToken, accessToken: response.access_token,
            expiresAt: Date.now() + response.expires_in * 1000, grantId: randomUUID() } }
        root.overrides = root.overrides.filter(item => item.id !== source.id); root.overrides.push(source)
        root.googleFlows = root.googleFlows.filter(item => item !== flow)
        return { status: 'connected', source: sourceView(source) }
      }
      return claimed.previousId ? commitSourceChange(claimed.previousId, change) : store.update(change)
    } catch (error) {
      try { store.update(root => { const flow = root.googleFlows?.find(item => item.flowHash === claimed.flowHash); if (flow) flow.status = 'failed' }) } catch {}
      throw error
    }
  })
  async function api(source, path, options = {}) {
    let credential
    try { credential = await token(source, options.signal) }
    catch (error) {
      if (options.signal?.aborted && options.signal.reason?.name === 'TimeoutError') {
        throw Object.assign(new Error('provider_unavailable'), { code: 'upstream_unavailable' })
      }
      throw error
    }
    const url = new URL(path, apiRoot)
    if (url.origin !== 'https://www.googleapis.com' || !url.pathname.startsWith('/drive/v3/')) throw new Error('invalid_provider_url')
    try { return await fetcher(url, { ...options, headers: { ...options.headers, Authorization: 'Bearer ' + credential }, redirect: 'error' }) }
    catch (error) {
      if (options.signal?.aborted && options.signal.reason?.name !== 'TimeoutError') throw error
      throw Object.assign(new Error('provider_unavailable'), { code: 'upstream_unavailable' })
    }
  }
  async function listing(source, segments, signal) {
    const parent = segments.length ? decodeGoogleSegment(segments.at(-1)).id : 'root', entries = []; let pageToken
    for (let page = 0; page < 5; page++) {
      const url = new URL('files', apiRoot)
      url.searchParams.set('q', `'${parent}' in parents and trashed = false`)
      url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,size,modifiedTime,version,thumbnailVersion,thumbnailLink,capabilities(canDownload))')
      url.searchParams.set('pageSize', '100'); url.searchParams.set('orderBy', 'folder,name')
      if (pageToken) url.searchParams.set('pageToken', pageToken)
      const value = await json(await api(source, url.href, { signal }))
      if (!Array.isArray(value.files) || value.files.length > 100) throw new Error('invalid_response')
      for (const entry of value.files) {
        const projected = projectGoogleEntry(entry)
        if (projected) entries.push(projected)
      }
      pageToken = typeof value.nextPageToken === 'string' && value.nextPageToken.length <= 1024 ? value.nextPageToken : null
      if (!pageToken) break
    }
    return { entries, truncated: Boolean(pageToken) }
  }
  async function quota(source, signal) {
    return projectGoogleAbout(await json(await api(source, 'about?fields=storageQuota,user(displayName,emailAddress)', { signal })))
  }
  async function accountAvatar(source, signal, authorize) {
    const about = await json(await api(source, 'about?fields=user(photoLink)', { signal }))
    if (!await authorize()) fail('session_forbidden', 403)
    const link = about?.user?.photoLink
    if (typeof link !== 'string' || !link) return { image: null, keepPrevious: false }
    let url
    try { url = googleThumbnailUrl(link) } catch { return { image: null, keepPrevious: false } }
    let response
    try {
      response = await thumbnailTransport(url.href, await token(source, signal), signal)
      const mime = rasterMime(response.headers?.['content-type']), length = response.headers?.['content-length']
      if (response.statusCode !== 200) return { image: null, keepPrevious: true }
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(mime) ||
          length !== undefined && (!/^\d+$/.test(length) || Number(length) > 128 * 1024) ||
          ![undefined, 'identity'].includes(response.headers?.['content-encoding'])) return { image: null, keepPrevious: false }
      const image = await readRaster(response, mime, 128 * 1024, signal, authorize)
      return avatarImageDimensions(image.bytes, image.mime) ? { image, keepPrevious: false } : { image: null, keepPrevious: false }
    } catch (error) {
      if (signal.aborted && signal.reason?.name !== 'TimeoutError') throw error
      if (error?.code === 'forbidden') fail('session_forbidden', 403)
      return { image: null, keepPrevious: true }
    } finally { response?.destroy() }
  }
  async function openFile(source, segments, signal) {
    const entry = decodeGoogleSegment(segments.at(-1)), id = encodeURIComponent(entry.id)
    const info = await json(await api(source, `files/${id}?fields=id,name,mimeType,size,capabilities(canDownload)`, { signal }))
    if (info.id !== entry.id || info.name !== entry.name || info.mimeType === folderType || info.capabilities?.canDownload !== true) fail('not_found', 404)
    const native = typeof info.mimeType === 'string' && info.mimeType.startsWith('application/vnd.google-apps.')
    let downloadName = entry.name
    if (native && !downloadName.toLowerCase().endsWith('.pdf')) {
      while (Buffer.byteLength(downloadName) > 251) downloadName = Array.from(downloadName).slice(0, -1).join('')
      downloadName += '.pdf'
    }
    const path = native ? `files/${id}/export?mimeType=application%2Fpdf` : `files/${id}?alt=media`
    const response = await parseResult(await api(source, path, { signal, headers: { 'Accept-Encoding': 'identity' } }))
    let length
    try { length = transferLength(response.headers.get('content-length')) } catch {
      await response.body?.cancel().catch(() => {}); fail('unavailable', 502)
    }
    if (!response.body || ![null, 'identity'].includes(response.headers.get('content-encoding'))) {
      await response.body?.cancel().catch(() => {}); fail('unavailable', 502)
    }
    return { body: response.body, ...length, name: downloadName, native }
  }
  async function imageMetadata(source, segments, signal) {
    const entry = decodeGoogleSegment(segments.at(-1)), id = encodeURIComponent(entry.id)
    const info = await json(await api(source, `files/${id}?fields=id,name,mimeType,size,version,thumbnailVersion,thumbnailLink,capabilities(canDownload)`, { signal }))
    if (info.id !== entry.id) fail('not_found', 404)
    if (info.name !== entry.name) fail('conflict', 409)
    if (info.mimeType === folderType || info.mimeType === 'application/vnd.google-apps.shortcut') fail('unsupported_media_type', 415)
    return info
  }
  function thumbnailVersion(info) {
    return /^\d{1,32}$/.test(info.version ?? '') && /^\d{1,32}$/.test(info.thumbnailVersion ?? '') ?
      info.version + ':' + info.thumbnailVersion : null
  }
  async function checkThumbnail(source, segments, version, signal) {
    const info = await imageMetadata(source, segments, signal)
    if (!info.thumbnailLink || !version) fail('upstream_unavailable', 502)
    if (thumbnailVersion(info) !== version) fail('conflict', 409)
    googleThumbnailUrl(info.thumbnailLink)
  }
  async function openThumbnail(source, segments, signal, authorize, version) {
    const info = await imageMetadata(source, segments, signal)
    if (!info.thumbnailLink) fail('upstream_unavailable', 502)
    if (version && thumbnailVersion(info) !== version) fail('conflict', 409)
    const url = googleThumbnailUrl(info.thumbnailLink)
    let response
    try { response = await thumbnailTransport(url.href, await token(source, signal), signal) }
    catch (error) {
      if (signal.aborted && signal.reason?.name !== 'TimeoutError') throw error
      if (/^invalid_thumbnail/.test(error?.message ?? '')) throw error
      throw Object.assign(new Error('provider_unavailable'), { code: 'upstream_unavailable' })
    }
    const type = rasterMime(response.headers?.['content-type'])
    const length = response.headers?.['content-length']
    if ([401, 403, 404].includes(response.statusCode)) { response.destroy(); fail('upstream_unavailable', 502) }
    if (response.statusCode === 429 || response.statusCode >= 500) { response.destroy(); fail('upstream_unavailable', 502) }
    if (response.statusCode !== 200 || !type || length !== undefined && (!/^\d+$/.test(length) || Number(length) > thumbnailByteLimit) ||
        ![undefined, 'identity'].includes(response.headers?.['content-encoding'])) {
      response.destroy(); fail('unavailable', 502)
    }
    try { return await readRaster(response, type, thumbnailByteLimit, signal, authorize) }
    finally { response.destroy() }
  }
  async function openPreview(source, segments, signal) {
    const info = await imageMetadata(source, segments, signal), mime = rasterMime(info.mimeType)
    if (!mime || info.capabilities?.canDownload !== true || info.size !== undefined && (typeof info.size !== 'string' || !/^\d+$/.test(info.size))) fail('unsupported_media_type', 415)
    const response = await parseResult(await api(source, `files/${encodeURIComponent(info.id)}?alt=media`, { signal, headers: { 'Accept-Encoding': 'identity' } }))
    let length
    try { length = transferLength(response.headers.get('content-length')).length } catch {
      await response.body?.cancel().catch(() => {}); fail('unavailable', 502)
    }
    const decimal = value => value.replace(/^0+/, '') || '0'
    if (!response.body || length !== undefined && info.size !== undefined && decimal(length) !== decimal(info.size) ||
        ![null, 'identity'].includes(response.headers.get('content-encoding'))) {
      await response.body?.cancel().catch(() => {}); fail('unavailable', 502)
    }
    return { body: response.body, mime, length, expectedSize: info.size }
  }
  async function createFolder(source, parentId, name, signal) {
    if (!(parentId === 'root' || idPattern.test(parentId)) || !safeName(name)) throw new Error('invalid_input')
    const result = await json(await api(source, 'files?fields=id,name,mimeType', { method: 'POST', signal,
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, mimeType: folderType, parents: [parentId] }) }))
    if (!idPattern.test(result.id ?? '') || result.name !== name || result.mimeType !== folderType) throw new Error('invalid_response')
    return result.id
  }
  async function uploadFile(source, parentId, entry, stream, signal, authorize) {
    try {
      if (!idPattern.test(parentId) || !safeName(entry.name) || !Number.isSafeInteger(entry.size) || entry.size < 0) throw new Error('invalid_input')
      if (!await authorize()) fail('forbidden', 403)
      const credential = await token(source, signal), url = new URL('https://www.googleapis.com/upload/drive/v3/files')
      url.searchParams.set('uploadType', 'resumable'); url.searchParams.set('fields', 'id,name,size,md5Checksum')
      const init = await fetcher(url, { method: 'POST', signal, redirect: 'error', headers: { Authorization: 'Bearer ' + credential,
        'Content-Type': 'application/json; charset=utf-8', 'X-Upload-Content-Type': 'application/octet-stream', 'X-Upload-Content-Length': String(entry.size) },
        body: JSON.stringify({ name: entry.name, parents: [parentId] }) })
      if (!init.ok) { await init.body?.cancel().catch(() => {}); throw new Error('upload_unavailable') }
      const location = init.headers.get('location')
      await init.body?.cancel().catch(() => {})
      let session
      try { session = new URL(location ?? '') } catch { throw new Error('invalid_upload_url') }
      if (session.origin !== 'https://www.googleapis.com' || !session.pathname.startsWith('/upload/drive/v3/files') || session.username || session.password || session.hash) throw new Error('invalid_upload_url')
      const digest = createHash('md5'), sha256 = createHash('sha256'); let bytes = 0, checked = 0
      const body = Readable.from((async function* () {
        for await (const chunk of stream) {
          signal.throwIfAborted(); bytes += chunk.length; digest.update(chunk); sha256.update(chunk)
          if (bytes > entry.size) throw new Error('source_changed')
          if (bytes - checked >= 1024 * 1024) { if (!await authorize()) fail('forbidden', 403); checked = bytes }
          yield chunk
        }
        if (bytes !== entry.size) throw new Error('source_changed')
        if (!await authorize()) fail('forbidden', 403)
      })())
      const response = await fetcher(session, { method: 'PUT', signal, redirect: 'error', duplex: 'half',
        headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(entry.size) }, body })
      const uploaded = await json(response)
      if (!idPattern.test(uploaded.id ?? '') || uploaded.name !== entry.name || Number(uploaded.size) !== entry.size ||
          typeof uploaded.md5Checksum !== 'string' || uploaded.md5Checksum.toLowerCase() !== digest.digest('hex')) throw new Error('backup_verification_failed')
      if (!await authorize()) fail('forbidden', 403)
      return { id: uploaded.id, size: entry.size, sha256: sha256.digest('hex') }
    } finally { stream?.destroy?.() }
  }
  return { token, api, listing, quota, accountAvatar, openFile, checkThumbnail, openThumbnail, openPreview, currentSource, createFolder, uploadFile, callback }
}
