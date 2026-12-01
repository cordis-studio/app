import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import tls from 'node:tls'
import { ensureThumbnailSecret, thumbnailCacheContext } from '../plugins/external-storage/cache-context.js'
import { createGoogleThumbnailTransport, googleThumbnailUrl, readRaster } from '../plugins/external-storage/image-proxy.js'
import { rasterSignature } from '../plugins/external-storage/image-types.js'
import { createExternalStoragePlugin } from '../plugins/external-storage/server.js'
import { encodeGoogleSegment, projectGoogleEntry } from '../plugins/external-storage/google-drive.js'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==', 'base64')
const signal = () => new AbortController().signal
const bytes = async body => Buffer.isBuffer(body) ? body : Buffer.concat(await Array.fromAsync(body))

test('33 MiB downloads start streaming before the provider finishes', { timeout: 5000 }, async () => {
  const google = { id: 'fixture-drive', type: 'google-drive', label: 'Fixture', subjects: ['alice'], revision: 1,
    google: { grantId: 'grant', refreshToken: 'synthetic', accessToken: 'synthetic', expiresAt: Date.now() + 3_600_000 } }
  const root = { version: 1, overrides: [google], removed: [] }
  const state = { read: () => structuredClone(root), update: callback => callback(root) }
  const item = { id: 'file', name: 'stream.png', mimeType: 'image/png', size: String(33 * 1024 ** 2), capabilities: { canDownload: true } }
  let bodies = 0
  const fetcher = async input => {
    const url = new URL(input.href ?? input)
    if (url.hostname === 'www.googleapis.com' && !url.searchParams.has('alt')) return Response.json(item)
    bodies++
    return new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array([1, 2, 3])) } }),
      { headers: { 'Content-Length': item.size } })
  }
  const routes = new Map(), disposers = []
  const plugin = createExternalStoragePlugin({ sources: [{ id: 'fixture-dav', label: 'Fixture',
    url: 'http://127.0.0.1/vault/', subjects: ['alice'] }], state, origin: 'http://localhost:3000', fetcher,
    respond: (status, body, headers) => ({ status, body, headers }) })
  plugin.apply({ effect(fn) { disposers.push(fn()) }, platformRoutes: { register(name, _options, handler) { routes.set(name, handler) } },
    platformActions: { register() {} }, platformStorage: {}, platformTasks: {} })
  const principal = { id: 'alice', kind: 'user', credential: { kind: 'session' }, permissions: ['storage:access', 'storage:read'] }
  const ctx = { principal, signal: signal(), reauthorize: async () => true }
  for (const [source, path] of [['fixture-drive', encodeGoogleSegment(item)], ['fixture-dav', item.name]]) {
    const query = new URLSearchParams({ source, path })
    const response = await routes.get('content')({ url: `/v1/plugins/external-storage/content?${query}` }, ctx)
    assert.equal(response.status, 200)
    assert.equal(response.headers['Content-Length'], item.size)
    const first = await new Promise((resolve, reject) => { response.body.once('data', resolve); response.body.once('error', reject) })
    assert.deepEqual([...first], [1, 2, 3])
    response.body.destroy()
  }
  assert.equal(bodies, 2)
  for (const dispose of disposers) dispose?.()
})

test('streaming downloads withhold completion after revocation and reject truncated bodies', async t => {
  const root = {}, state = { read: () => structuredClone(root), update: callback => callback(root) }
  const routes = new Map(), disposers = []
  let controller, allowed = true, truncate = false, unknownLength = false
  const fetcher = async () => new Response(new ReadableStream({ start(value) {
    controller = value; value.enqueue(new Uint8Array([1, 2, 3, 4]))
    if (truncate) value.close()
  } }), { headers: unknownLength ? {} : { 'Content-Length': '8' } })
  const plugin = createExternalStoragePlugin({ sources: [{ id: 'fixture-dav', label: 'Fixture',
    url: 'http://127.0.0.1/vault/', subjects: ['alice'] }], state, origin: 'http://localhost:3000', fetcher,
    respond: (status, body, headers) => ({ status, body, headers }) })
  plugin.apply({ effect(fn) { disposers.push(fn()) }, platformRoutes: { register(name, _options, handler) { routes.set(name, handler) } },
    platformActions: { register() {} }, platformStorage: {}, platformTasks: {} })
  t.after(() => { for (const dispose of disposers) dispose?.() })
  const principal = { id: 'alice', kind: 'user', credential: { kind: 'session' }, permissions: ['storage:access', 'storage:read'] }
  const context = { principal, signal: signal(), reauthorize: async () => allowed }
  const get = () => routes.get('content')({ url: '/v1/plugins/external-storage/content?source=fixture-dav&path=file.bin' }, context)
  const response = await get(), iterator = response.body[Symbol.asyncIterator]()
  assert.deepEqual([...(await iterator.next()).value], [1, 2, 3, 4])
  allowed = false; controller.enqueue(new Uint8Array([5, 6, 7, 8])); controller.close()
  await assert.rejects(iterator.next(), error => error.code === 'forbidden')
  allowed = true; truncate = true
  await assert.rejects(bytes((await get()).body), error => error.code === 'invalid_response')
  truncate = false; unknownLength = true
  const unknown = (await get()).body[Symbol.asyncIterator]()
  assert.deepEqual([...(await unknown.next()).value], [1, 2, 3])
  controller.enqueue(new Uint8Array([5])); controller.close()
  const remainder = []
  for await (const chunk of { [Symbol.asyncIterator]: () => unknown }) remainder.push(...chunk)
  assert.deepEqual(remainder, [4, 5])
})

test('thumbnail connection keys isolate users, grants and actual WebDAV credentials', () => {
  const root = {}, store = { update: callback => callback(root) }
  const secret = ensureThumbnailSecret(store)
  assert.equal(ensureThumbnailSecret(store), secret)
  const user = { id: 'alice' }, source = { id: 'dav', url: 'https://dav.test/', username: 'user', passwordEnv: 'DAV_PASSWORD', subjects: ['alice'] }
  const first = thumbnailCacheContext(secret, user, source, { DAV_PASSWORD: 'one' })
  const changed = thumbnailCacheContext(secret, user, source, { DAV_PASSWORD: 'two' })
  assert.notEqual(first.namespace, changed.namespace)
  assert.notEqual(first.key, changed.key)
  assert.notEqual(first.namespace, thumbnailCacheContext(secret, { id: 'bob' }, source, { DAV_PASSWORD: 'one' }).namespace)
  assert.notEqual(first.namespace, thumbnailCacheContext(secret, user, { ...source, revision: 1 }, { DAV_PASSWORD: 'one' }).namespace)
  assert.equal(thumbnailCacheContext(secret, user, source, {}), null)
  const drive = { id: 'drive', type: 'google-drive', subjects: ['alice'], google: { grantId: 'grant-1', refreshToken: 'synthetic' } }
  assert.notEqual(thumbnailCacheContext(secret, user, drive).namespace,
    thumbnailCacheContext(secret, user, { ...drive, google: { ...drive.google, grantId: 'grant-2' } }).namespace)
  assert.notEqual(thumbnailCacheContext(secret, user, drive).namespace,
    thumbnailCacheContext(secret, user, { ...drive, google: { ...drive.google, refreshToken: 'different' } }).namespace)
})

test('only fixed Google image hosts and validated public pinned addresses receive authorization', async () => {
  assert.equal(googleThumbnailUrl('https://lh3.googleusercontent.com/file?s=1').hostname, 'lh3.googleusercontent.com')
  for (const url of ['http://lh3.googleusercontent.com/a', 'https://lh3.googleusercontent.com:444/a',
    'https://evil.googleusercontent.com/a', 'https://lh3.googleusercontent.com.evil.invalid/a',
    'https://user@lh3.googleusercontent.com/a', 'https://127.0.0.1/a']) assert.throws(() => googleThumbnailUrl(url))
  let connected = false
  const bad = createGoogleThumbnailTransport({ env: {}, resolve: async () => [{ address: '127.0.0.1', family: 4 }], connect() { connected = true } })
  await assert.rejects(bad('https://lh3.googleusercontent.com/a', 'synthetic', signal()))
  assert.equal(connected, false)
  let options
  const good = createGoogleThumbnailTransport({ env: {}, resolve: async () => [{ address: '8.8.8.8', family: 4 }], connect(url, supplied, callback) {
    options = supplied
    const request = new EventEmitter(); request.end = () => callback(Object.assign(Readable.from([png]), { statusCode: 200, headers: {} }))
    return request
  } })
  await good('https://lh3.googleusercontent.com/a', 'synthetic', signal())
  assert.equal(options.headers.Authorization, 'Bearer synthetic')
  assert.equal(options.rejectUnauthorized, true)
  await new Promise((resolve, reject) => options.lookup('lh3.googleusercontent.com', {}, (error, address) => {
    if (error) reject(error); else { assert.equal(address, '8.8.8.8'); resolve() }
  }))
  await new Promise(resolve => options.lookup('evil.invalid', {}, error => { assert.ok(error); resolve() }))
})

test('a configured local proxy receives only pinned public CONNECT targets and never falls back to direct', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cordiss-proxy-fixture-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const keyFile = path.join(dir, 'key.pem'), certFile = path.join(dir, 'cert.pem')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=lh3.googleusercontent.com',
    '-addext', 'subjectAltName=DNS:lh3.googleusercontent.com,DNS:cloudflare-dns.com', '-keyout', keyFile, '-out', certFile], { stdio: 'ignore' })
  const key = await readFile(keyFile), cert = await readFile(certFile), requests = [], targets = []
  let privateDns = false
  const upstream = https.createServer({ key, cert }, (request, response) => {
    requests.push({ host: request.headers.host, authorization: request.headers.authorization })
    if (request.headers.host === 'cloudflare-dns.com') {
      const type = new URL(request.url, 'https://cloudflare-dns.com').searchParams.get('type')
      const body = JSON.stringify({ Status: 0, Answer: type === 'A' ? [{ type: 1, data: privateDns ? '127.0.0.1' : '8.8.8.8' }] : [] })
      response.writeHead(200, { 'Content-Type': 'application/dns-json', 'Content-Length': String(Buffer.byteLength(body)) }); response.end(body)
      return
    }
    response.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(png.length) }); response.end(png)
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const proxy = http.createServer()
  proxy.on('connect', (request, socket, head) => {
    targets.push({ url: request.url, authorization: request.headers.authorization })
    const remote = net.connect(upstream.address().port, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) remote.write(head)
      socket.pipe(remote); remote.pipe(socket)
    })
    remote.on('error', () => socket.destroy()); socket.on('error', () => remote.destroy())
  })
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
  t.after(() => { proxy.closeAllConnections(); proxy.close(); upstream.closeAllConnections(); upstream.close() })
  const env = { https_proxy: `http://127.0.0.1:${proxy.address().port}` }
  let direct = false; const tlsOptions = []
  const transport = createGoogleThumbnailTransport({ env,
    resolve: async () => [{ address: '198.18.0.9', family: 4 }],
    connect() { direct = true; throw new Error('unexpected_direct') },
    wrapTls: options => { tlsOptions.push(options); return tls.connect({ ...options, ca: cert }) },
  })
  const response = await transport('https://lh3.googleusercontent.com/synthetic?size=1', 'synthetic-bearer', signal())
  assert.equal((await readRaster(response, response.headers['content-type'], 1024, signal(), async () => true)).mime, 'image/png')
  assert.equal(targets.filter(target => target.url === '1.1.1.1:443').length, 2)
  assert.equal(targets.filter(target => target.url === '8.8.8.8:443').length, 1)
  assert.ok(targets.every(target => target.authorization === undefined))
  assert.deepEqual(requests.filter(request => request.host === 'lh3.googleusercontent.com'),
    [{ host: 'lh3.googleusercontent.com', authorization: 'Bearer synthetic-bearer' }])
  assert.ok(requests.filter(request => request.host === 'cloudflare-dns.com').every(request => request.authorization === undefined))
  assert.ok(tlsOptions.some(options => options.servername === 'lh3.googleusercontent.com'))
  assert.ok(tlsOptions.every(options => options.rejectUnauthorized === true))
  assert.equal(direct, false)
  privateDns = true
  await assert.rejects(transport('https://lh3.googleusercontent.com/a', 'synthetic', signal()), /invalid_thumbnail_address/)
  assert.equal(targets.filter(target => target.url === '8.8.8.8:443').length, 1)
  const unreachable = createGoogleThumbnailTransport({ env: { https_proxy: 'http://127.0.0.1:1' },
    resolve: async () => [{ address: '8.8.8.8', family: 4 }], connect() { direct = true } })
  await assert.rejects(unreachable('https://lh3.googleusercontent.com/a', 'synthetic', AbortSignal.timeout(1000)))
  assert.equal(direct, false)
  const invalid = createGoogleThumbnailTransport({ env: { https_proxy: 'socks5://127.0.0.1:1080' }, connect() { direct = true } })
  await assert.rejects(invalid('https://lh3.googleusercontent.com/a', 'synthetic', signal()), /invalid_thumbnail_proxy/)
  assert.equal(direct, false)
})

test('raster payloads reject active content, wrong MIME, oversize and revoked permission', async () => {
  assert.equal(rasterSignature(png), 'image/png')
  assert.equal((await readRaster(Readable.from([png]), 'image/png', 1024, signal(), async () => true)).mime, 'image/png')
  await assert.rejects(readRaster(Readable.from([Buffer.from('<svg onload="alert(1)"></svg>')]), 'image/png', 1024, signal(), async () => true))
  await assert.rejects(readRaster(Readable.from([png]), 'image/svg+xml', 1024, signal(), async () => true))
  await assert.rejects(readRaster(Readable.from([png]), 'image/png', 4, signal(), async () => true))
  await assert.rejects(readRaster(Readable.from([png]), 'image/png', 1024, signal(), async () => false), { code: 'forbidden' })
})

test('Google capabilities and proxy responses do not expose OAuth or thumbnail links', async () => {
  const source = { id: 'gdrive-test', type: 'google-drive', label: 'Fixture', subjects: ['alice'], revision: 1,
    google: { grantId: 'grant', refreshToken: 'synthetic-refresh', accessToken: 'synthetic-access', expiresAt: Date.now() + 3_600_000 } }
  const root = { version: 1, overrides: [source], removed: [] }
  const state = { read: () => structuredClone(root), update: callback => callback(root) }
  const item = { id: 'img', name: 'image.png', mimeType: 'image/png', size: String(png.length), version: '7', thumbnailVersion: '3',
    thumbnailLink: 'https://lh3.googleusercontent.com/opaque-private', capabilities: { canDownload: true } }
  const itemTwo = { ...item, id: 'img-two', name: 'other.png' }
  const projected = projectGoogleEntry(item)
  assert.deepEqual(projected.capabilities, { download: true, thumbnail: true, preview: true })
  assert.equal(projectGoogleEntry({ ...item, capabilities: {} }).capabilities.download, false)
  assert.equal(projectGoogleEntry({ ...item, capabilities: { canDownload: false } }).capabilities.preview, false)
  assert.equal(projectGoogleEntry({ ...item, thumbnailLink: 'https://evil.invalid/secret' }).capabilities.thumbnail, false)
  assert.doesNotMatch(JSON.stringify(projected), /opaque-private|synthetic-access/)
  const routes = new Map(), actions = new Map(), disposers = []
  let listingFailure = null, metadataDenied = false, holdNextMetadata = false, releaseMetadata, metadataStarted
  let metadataSeen = new Promise(resolve => { metadataStarted = resolve })
  const fetcher = async input => {
    const url = new URL(input.href ?? input)
    if (url.pathname === '/drive/v3/files') {
      if (listingFailure) return Response.json(listingFailure.body ?? {}, { status: listingFailure.status })
      return Response.json({ files: [item, itemTwo] })
    }
    if (url.pathname === '/drive/v3/files/img' && url.searchParams.get('alt') === 'media') return new Response(png, { headers: { 'Content-Length': String(png.length), 'Content-Type': 'image/png' } })
    if (url.pathname === '/drive/v3/files/img') {
      if (holdNextMetadata) {
        holdNextMetadata = false; metadataStarted()
        await new Promise(resolve => { releaseMetadata = resolve })
        return Response.json(item)
      }
      return Response.json(item)
    }
    if (url.pathname === '/drive/v3/files/img-two') return metadataDenied ? new Response(null, { status: 403 }) : Response.json(itemTwo)
    throw new Error('unexpected_request')
  }
  let thumbnailCalls = 0, thumbnailMode = 'valid'
  const thumbnailTransport = async (url, credential) => {
    assert.equal(url, item.thumbnailLink); assert.equal(credential, 'synthetic-access'); thumbnailCalls++
    if (thumbnailMode === 'redirect') return Object.assign(Readable.from([]), { statusCode: 302, headers: { location: 'https://evil.invalid/' } })
    if (thumbnailMode === 'denied') return Object.assign(Readable.from([]), { statusCode: 403, headers: {} })
    if (thumbnailMode === 'active') return Object.assign(Readable.from([Buffer.from('<svg onload="alert(1)"></svg>')]),
      { statusCode: 200, headers: { 'content-type': 'image/png' } })
    if (thumbnailMode === 'oversize') return Object.assign(Readable.from([]),
      { statusCode: 200, headers: { 'content-type': 'image/png', 'content-length': String(3 * 1024 * 1024) } })
    return Object.assign(Readable.from([png]), { statusCode: 200, headers: { 'content-type': 'image/png', 'content-length': String(png.length) } })
  }
  const plugin = createExternalStoragePlugin({ sources: [], state, origin: 'http://localhost:3000', fetcher, thumbnailTransport,
    respond: (status, body, headers) => ({ status, body, headers }) })
  plugin.apply({ effect(fn) { disposers.push(fn()) }, platformRoutes: { register(name, _options, handler) { routes.set(name, handler) } },
    platformActions: { register(name, _metadata, handler) { actions.set(name, handler) } }, platformStorage: {}, platformTasks: {} })
  const principal = { id: 'alice', kind: 'user', credential: { kind: 'session' }, permissions: ['storage:access', 'storage:read'] }
  const path = encodeGoogleSegment(item), ctx = { principal, signal: signal(), reauthorize: async () => true,
    trustedOrigin: 'https://fixture.example', trustedTransport: 'https' }
  const listing = await routes.get('listing')({ url: '/v1/plugins/external-storage/listing?source=gdrive-test' }, ctx)
  assert.ok(listing.thumbnailCache?.namespace && listing.thumbnailCache?.key)
  assert.doesNotMatch(JSON.stringify(listing), /opaque-private|synthetic-access|synthetic-refresh/)
  for (const reason of ['rateLimitExceeded', 'userRateLimitExceeded']) {
    listingFailure = { status: 403, body: { error: { errors: [{ reason }] } } }
    const limited = await routes.get('listing')({ url: '/v1/plugins/external-storage/listing?source=gdrive-test' }, ctx)
    assert.equal(limited.status, 502); assert.equal(limited.body.error, 'upstream_unavailable')
  }
  listingFailure = { status: 429 }
  assert.equal((await routes.get('listing')({ url: '/v1/plugins/external-storage/listing?source=gdrive-test' }, ctx)).body.error, 'upstream_unavailable')
  for (const status of [401, 403, 404]) {
    listingFailure = { status }
    const denied = await routes.get('listing')({ url: '/v1/plugins/external-storage/listing?source=gdrive-test' }, ctx)
    assert.ok([403, 404].includes(denied.status))
  }
  listingFailure = null
  const query = `source=gdrive-test&path=${encodeURIComponent(path)}`
  const check = await routes.get('thumbnail-check')({ url: `/v1/plugins/external-storage/thumbnail-check?${query}&version=7%3A3` }, ctx)
  assert.deepEqual(check, { ok: true })
  const thumb = await routes.get('thumbnail')({ url: `/v1/plugins/external-storage/thumbnail?${query}&version=7%3A3` }, ctx)
  assert.equal(thumb.status, 200); assert.equal(thumb.headers['Content-Type'], 'image/png')
  assert.equal(thumb.headers['X-Content-Type-Options'], 'nosniff'); assert.equal(thumb.headers['Cache-Control'], 'no-store')
  assert.deepEqual(await bytes(thumb.body), png); assert.equal(thumbnailCalls, 1)
  const preview = await routes.get('preview')({ url: `/v1/plugins/external-storage/preview?${query}` }, ctx)
  assert.equal(preview.status, 200); assert.deepEqual(await bytes(preview.body), png)
  const cacheRoute = () => routes.get('thumbnail-cache-context')({ url: '/v1/plugins/external-storage/thumbnail-cache-context?source=gdrive-test' }, ctx)
  const beforeThumbnailFailure = (await cacheRoute()).thumbnailCache.namespace
  thumbnailMode = 'denied'
  const thumbnailFailure = await routes.get('thumbnail')({ url: `/v1/plugins/external-storage/thumbnail?${query}` }, ctx)
  assert.equal(thumbnailFailure.status, 502); assert.equal(thumbnailFailure.body.error, 'upstream_unavailable')
  assert.equal((await cacheRoute()).thumbnailCache.namespace, beforeThumbnailFailure)
  assert.equal((await routes.get('listing')({ url: '/v1/plugins/external-storage/listing?source=gdrive-test' }, ctx)).entries.length, 2)
  thumbnailMode = 'valid'
  holdNextMetadata = true
  const inFlight = routes.get('thumbnail-check')({ url: `/v1/plugins/external-storage/thumbnail-check?${query}&version=7%3A3` }, ctx)
  await metadataSeen
  metadataDenied = true
  const otherQuery = `source=gdrive-test&path=${encodeURIComponent(encodeGoogleSegment(itemTwo))}`
  const deniedFile = await routes.get('thumbnail-check')({ url: `/v1/plugins/external-storage/thumbnail-check?${otherQuery}&version=7%3A3` }, ctx)
  assert.equal(deniedFile.status, 403)
  const afterFileDenial = (await cacheRoute()).thumbnailCache.namespace
  assert.notEqual(afterFileDenial, beforeThumbnailFailure)
  releaseMetadata()
  assert.equal((await inFlight).status, 409, 'Older concurrent work cannot return after revocation')
  assert.deepEqual((await routes.get('listing')({ url: '/v1/plugins/external-storage/listing?source=gdrive-test' }, ctx)).entries.map(entry => entry.id), ['img'])
  metadataDenied = false
  assert.equal((await routes.get('listing')({ url: '/v1/plugins/external-storage/listing?source=gdrive-test' }, ctx)).entries.length, 2)
  const denied = await routes.get('thumbnail')({ url: `/v1/plugins/external-storage/thumbnail?${query}` },
    { ...ctx, principal: { ...principal, id: 'bob' } })
  assert.equal(denied.status, 404)
  const revoked = await routes.get('thumbnail')({ url: `/v1/plugins/external-storage/thumbnail?${query}` },
    { ...ctx, reauthorize: async () => false })
  assert.equal(revoked.status, 403)
  let checks = 0
  const revokedDuringRead = await routes.get('thumbnail')({ url: `/v1/plugins/external-storage/thumbnail?${query}` },
    { ...ctx, reauthorize: async () => ++checks === 1 })
  assert.equal(revokedDuringRead.status, 403)
  for (const mode of ['redirect', 'active', 'oversize']) {
    thumbnailMode = mode
    assert.equal((await routes.get('thumbnail')({ url: `/v1/plugins/external-storage/thumbnail?${query}` }, ctx)).status, 502)
  }
  for (const dispose of disposers) dispose?.()
})

test('WebDAV cache revalidation uses a strong ETag and cancels a server that ignores Range', async () => {
  const root = {}, state = { read: () => structuredClone(root), update: callback => callback(root) }
  const routes = new Map(), disposers = []
  const etag = '"fixture-1"'
  const xml = `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/vault/image.png</d:href><d:propstat><d:prop>
    <d:resourcetype/><d:getcontentlength>${png.length}</d:getcontentlength><d:getetag>${etag}</d:getetag>
    </d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`
  let ignoreRange = false, cancelled = false
  const fetcher = async (_url, options) => {
    if (options.method === 'PROPFIND') return new Response(xml, { status: 207 })
    if (options.headers.Range && ignoreRange) return new Response(new ReadableStream({ cancel() { cancelled = true } }), {
      status: 200, headers: { 'Content-Length': String(1024 ** 3), ETag: etag },
    })
    if (options.headers.Range) return new Response(new Uint8Array([png[0]]), { status: 206,
      headers: { ETag: etag, 'Content-Range': `bytes 0-0/${png.length}`, 'Content-Length': '1' } })
    return new Response(png, { status: 200, headers: { ETag: etag, 'Content-Type': 'image/png', 'Content-Length': String(png.length) } })
  }
  const plugin = createExternalStoragePlugin({ sources: [{ id: 'dav', label: 'Fixture', url: 'http://127.0.0.1/vault/', subjects: ['alice'] }],
    state, origin: 'http://localhost:3000', fetcher, respond: (status, body, headers) => ({ status, body, headers }) })
  plugin.apply({ effect(fn) { disposers.push(fn()) }, platformRoutes: { register(name, _options, handler) { routes.set(name, handler) } },
    platformActions: { register() {} }, platformStorage: {}, platformTasks: {} })
  const principal = { id: 'alice', kind: 'user', credential: { kind: 'session' }, permissions: ['storage:access', 'storage:read'] }
  const ctx = { principal, signal: signal(), reauthorize: async () => true }
  const listing = await routes.get('listing')({ url: '/v1/plugins/external-storage/listing?source=dav' }, ctx)
  const version = listing.entries[0].cacheVersion
  assert.match(version, /^[a-f0-9]{64}$/)
  const query = `source=dav&path=image.png&version=${version}`
  assert.deepEqual(await routes.get('thumbnail-check')({ url: '/v1/plugins/external-storage/thumbnail-check?' + query }, ctx), { ok: true })
  ignoreRange = true
  assert.equal((await routes.get('thumbnail-check')({ url: '/v1/plugins/external-storage/thumbnail-check?' + query }, ctx)).status, 502)
  assert.equal(cancelled, true)
  const image = await routes.get('thumbnail')({ url: '/v1/plugins/external-storage/thumbnail?' + query }, ctx)
  assert.equal(image.status, 200); assert.deepEqual(image.body, png)
  for (const dispose of disposers) dispose?.()
})
