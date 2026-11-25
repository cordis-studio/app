import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer as createHttp } from 'node:http'
import { createServer as createHttps } from 'node:https'
import { connect as openSocket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createGoogleThumbnailTransport } from '../plugins/external-storage/image-proxy.js'

const hostname = 'lh3.googleusercontent.com'
const resolverHost = 'cloudflare-dns.com'
const fixtureImage = 'https://' + hostname + '/fixture?size=1'
const proxyUser = 'fixture@user'
const proxyPassword = 'fixture:p@ss/%?#'
const basic = 'Basic ' + Buffer.from(proxyUser + ':' + proxyPassword).toString('base64')
const privateUser = 'fixture-private'
const privatePassword = Buffer.alloc(32, 19).toString('base64url')
const privateBasic = 'Basic ' + Buffer.from(privateUser + ':' + privatePassword).toString('base64')
const privateMode = { CORDISS_PROXY_SUBSCRIPTION_EGRESS: 'loopback' }
const privateUrl = 'http://' + privateUser + ':' + privatePassword + '@127.0.0.1:12345'
const bearer = 'fixture-origin-only'
const pinned = '8.8.8.8:443'
const thumbnailModule = new URL('../plugins/external-storage/image-proxy.js', import.meta.url).href

test('thumbnail proxy rejects ambiguous credentials and non-loopback or unsafe proxy URLs before DNS', async () => {
  const values = [
    'http://fixture@127.0.0.1:12345', 'http://:fixture@127.0.0.1:12345',
    'http://a%3Ab:fixture@127.0.0.1:12345', 'http://a:%0Afixture@127.0.0.1:12345',
    'http://a:%zz@127.0.0.1:12345', 'http://a:%C3@127.0.0.1:12345',
    'http://a:' + 'a'.repeat(513) + '@127.0.0.1:12345',
    'https://a:b@localhost:12345', 'socks5://a:b@localhost:12345',
    'http://a:b@fixture.invalid:12345', 'http://a:b@192.0.2.12:12345',
    'http://a:b@[2001:db8::12]:12345', 'http://a:b@127.0.0.1:0',
    'http://a:b@localhost:12345/other', 'http://a:b@localhost:12345/.',
    'http://a:b@localhost:12345/?', 'http://a:b@localhost:12345/#',
    'http://a:b@localhost:12345\n', 'http://a:b@localhost:12345\\',
  ]
  const environments = values.map(url => ({ https_proxy: url, HTTPS_PROXY: 'http://127.0.0.1:12345' }))
  environments.push(
    privateMode,
    { ...privateMode, HTTPS_PROXY: 'http://127.0.0.1:12345' },
    { ...privateMode, HTTP_PROXY: privateUrl },
    { ...privateMode, ALL_PROXY: privateUrl },
    { ...privateMode, HTTPS_PROXY: privateUrl, https_proxy: privateUrl + '/' },
    { ...privateMode, HTTPS_PROXY: privateUrl.replace(privatePassword, 'A'.repeat(42)) },
    { ...privateMode, HTTPS_PROXY: privateUrl.replace(privatePassword, 'A'.repeat(42) + 'B') },
    { ...privateMode, HTTPS_PROXY: privateUrl + '\n' },
  )
  for (const env of environments) {
    let calls = 0
    const connected = () => { calls++; throw new Error('unexpected connection') }
    const open = createGoogleThumbnailTransport({
      env: Object.freeze(env),
      resolve: connected, connect: connected, connectProxy: connected,
    })
    await assert.rejects(open(fixtureImage, bearer, AbortSignal.timeout(1000)),
      error => error.message === 'invalid_thumbnail_proxy')
    assert.equal(calls, 0)
  }
})

const fixtureScript = [
  "import assert from 'node:assert/strict'",
  "import { readFile } from 'node:fs/promises'",
  "import { connect as tlsConnect } from 'node:tls'",
  "const [, moduleUrl, certificatePath, outcome] = process.argv",
  "const { createGoogleThumbnailTransport } = await import(moduleUrl)",
  "const ca = await readFile(certificatePath)",
  "const [url, bearer, hostname] = ['https://lh3.googleusercontent.com/fixture?size=1', 'fixture-origin-only', 'lh3.googleusercontent.com']",
  "const names = ['https_proxy','HTTPS_PROXY','HTTP_PROXY','NO_PROXY','NODE_USE_ENV_PROXY']",
  "const before = names.map(name => process.env[name])",
  "const calls = { dns: 0, tls: 0, direct: 0 }",
  "const verifyDoh = outcome.startsWith('doh-')",
  "const resolver = 'cloudflare-dns.com'",
  "const transport = createGoogleThumbnailTransport({",
  "  async resolve(host, options) {",
  "    calls.dns++",
  "    assert.equal(options.all, true)",
  "    if (host === hostname) return [{address:verifyDoh ? '198.18.0.2' : '8.8.8.8', family:4}]",
  "    assert.ok(verifyDoh && host === resolver)",
  "    return [{address:outcome === 'doh-unverified' ? '198.18.0.3' : '8.8.4.4', family:4}]",
  "  },",
  "  wrapTls(options) {",
  "    calls.tls++",
  "    assert.ok([hostname, resolver].includes(options.servername) && options.rejectUnauthorized === true)",
  "    return tlsConnect({...options, ca})",
  "  },",
  "  connect() { calls.direct++; throw new Error('unexpected origin connection') },",
  "})",
  "const signal = AbortSignal.timeout(outcome === 'timeout' ? 500 : 3000)",
  "try {",
  "  if (outcome === 'ready' || outcome === 'doh-ready') {",
  "    const response = await transport(url, bearer, signal)",
  "    assert.equal(response.statusCode, 200)",
  "    const bytes = []",
  "    for await (const chunk of response) bytes.push(chunk)",
  "    assert.equal(Buffer.concat(bytes).toString(), 'test thumbnail')",
  "  } else if (outcome === 'timeout') {",
  "    await assert.rejects(transport(url, bearer, signal), error => error.name === 'AbortError')",
  "    assert.equal(signal.aborted, true)",
  "  } else if (outcome === 'doh-unverified') await assert.rejects(transport(url, bearer, signal), /invalid_thumbnail_dns/)",
  "  else await assert.rejects(transport(url, bearer, signal), /thumbnail_proxy_unavailable/)",
  "  assert.deepEqual(calls, { dns: verifyDoh ? 2 : 1, tls: outcome === 'doh-ready' ? 3 : outcome === 'ready' ? 1 : 0, direct: 0 })",
  "  assert.ok(names.every((name, i) => process.env[name] === before[i]))",
  "} catch { process.exitCode = 1 }",
].join('\n')

async function runIsolated(env, certificate, outcome) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', fixtureScript, '--', thumbnailModule, certificate, outcome], {
    env: { NODE_USE_ENV_PROXY: '1', ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8')
    stream.on('data', chunk => { output += chunk })
  }
  assert.deepEqual(await once(child, 'close'), [0, null], 'isolated transport assertions failed')
  const sensitive = [proxyUser, proxyPassword, encodeURIComponent(proxyUser), encodeURIComponent(proxyPassword),
    basic, bearer, privateUser, privatePassword, privateBasic, 'fixture-wrong']
  assert.ok(sensitive.every(value => !output.includes(value)), 'thumbnail transport logged a credential')
}

test('Basic thumbnail transport authenticates only the loopback proxy and never recurses or falls back', { timeout: 10000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-thumbnail-auth-'))
  const sockets = new Set()
  const servers = []
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    for (const server of servers) if (server.listening) await new Promise(resolve => server.close(resolve))
    await rm(directory, { recursive: true, force: true })
  })
  const keyPath = join(directory, 'key.pem'), certificate = join(directory, 'cert.pem')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=' + hostname, '-addext', 'subjectAltName=DNS:' + hostname + ',DNS:' + resolverHost,
    '-keyout', keyPath, '-out', certificate], { stdio: 'ignore' })
  const [key, cert] = await Promise.all([readFile(keyPath), readFile(certificate)])
  const targetCalls = [], proxyCalls = [], dnsCalls = []
  const target = createHttps({ key, cert }, (req, res) => {
    if (req.headers.host === resolverHost) {
      const query = new URL(req.url, 'https://' + resolverHost)
      const type = query.searchParams.get('type')
      dnsCalls.push({
        type, valid: query.pathname === '/dns-query' && query.searchParams.get('name') === hostname &&
          req.socket.servername === resolverHost && !req.headers.authorization && !req.headers['proxy-authorization'],
      })
      const answer = type === 'A' ? [{ type: 1, data: '8.8.8.8' }] : []
      res.end(JSON.stringify({ Status: 0, Answer: answer }))
      return
    }
    targetCalls.push({
      pinPreserved: req.socket.servername === hostname && req.headers.host === hostname,
      originalPath: req.url === '/fixture?size=1',
      bearer: req.headers.authorization === 'Bearer ' + bearer,
      proxyAuthorization: req.headers['proxy-authorization'] !== undefined,
    })
    res.end('test thumbnail')
  })
  let waitForTimeout = false, requireBasic = true, requireHostname = false, deniedHost
  let acceptedBasic = basic
  const proxy = createHttp((_request, response) => {
    proxyCalls.push({ unexpectedOrdinaryHttp: true })
    response.writeHead(405).end()
  })
  proxy.on('connect', (req, socket, head) => {
    const targetHostname = [hostname, resolverHost].find(host => req.url === host + ':443') ?? null
    const expectedAddress = req.headers['x-cordiss-expected-ip']
    const pinMatches = requireHostname
      ? targetHostname && expectedAddress === (targetHostname === hostname ? '8.8.8.8' : '8.8.4.4')
      : req.url === pinned && expectedAddress === undefined
    const entry = {
      pinned: Boolean(pinMatches && req.headers.host === req.url), targetHostname,
      basic: req.headers['proxy-authorization'] === acceptedBasic,
      anyProxyAuthorization: req.headers['proxy-authorization'] !== undefined,
      originAuthorization: req.headers.authorization !== undefined,
    }
    proxyCalls.push(entry)
    if (waitForTimeout) return
    if (!entry.pinned || deniedHost && targetHostname === deniedHost || entry.originAuthorization ||
        (requireBasic ? !entry.basic : entry.anyProxyAuthorization)) {
      socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nConnection: close\r\n\r\n')
      return
    }
    // This fake proxy only dials its synthetic TLS backend, never the test IP.
    const local = openSocket({ host: '127.0.0.1', port: target.address().port })
    socket.once('error', () => local.destroy())
    socket.once('close', () => local.destroy())
    local.once('error', () => socket.destroy())
    local.once('close', () => socket.destroy())
    local.once('connect', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) local.write(head)
      socket.pipe(local)
      local.pipe(socket)
    })
  })
  for (const server of [target, proxy]) {
    servers.push(server)
    server.on('connection', socket => {
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
    })
    await once(server.listen(0, '127.0.0.1'), 'listening')
  }
  const endpoint = ':' + proxy.address().port
  const withCredentials = 'http://' + encodeURIComponent(proxyUser) + ':' + encodeURIComponent(proxyPassword) + '@localhost' + endpoint
  const differentEnv = 'http://fixture-wrong:fixture-wrong@127.0.0.1' + endpoint
  const anonymous = 'http://127.0.0.1' + endpoint
  const selection = { https_proxy: withCredentials, HTTPS_PROXY: differentEnv, HTTP_PROXY: differentEnv }
  const expectedProxy = { pinned: true, targetHostname: null, basic: true, anyProxyAuthorization: true, originAuthorization: false }
  const expectedTarget = { pinPreserved: true, originalPath: true, bearer: true, proxyAuthorization: false }

  for (const bypass of [undefined, 'localhost,127.0.0.1,::1,[::1]']) {
    const index = proxyCalls.length, targetIndex = targetCalls.length
    const env = { ...selection, ...(bypass && { NO_PROXY: bypass }) }
    await runIsolated(env, certificate, 'ready')
    assert.deepEqual(proxyCalls.slice(index), [expectedProxy])
    assert.deepEqual(targetCalls.slice(targetIndex), [expectedTarget])
  }

  for (const scenario of ['reject', 'timeout']) {
    const index = proxyCalls.length, targetIndex = targetCalls.length
    waitForTimeout = scenario === 'timeout'
    await runIsolated({ HTTPS_PROXY: differentEnv, HTTP_PROXY: withCredentials }, certificate, scenario)
    assert.deepEqual(proxyCalls.slice(index), [{ ...expectedProxy, basic: false }])
    assert.equal(targetCalls.length, targetIndex)
  }

  waitForTimeout = false
  requireBasic = false
  const index = proxyCalls.length, targetIndex = targetCalls.length
  await runIsolated({ HTTPS_PROXY: anonymous, HTTP_PROXY: differentEnv }, certificate, 'ready')
  assert.deepEqual(proxyCalls.slice(index), [{ ...expectedProxy, basic: false, anyProxyAuthorization: false }])
  assert.deepEqual(targetCalls.slice(targetIndex), [expectedTarget])

  requireBasic = requireHostname = true
  acceptedBasic = privateBasic
  const authenticatedGateway = 'http://' + privateUser + ':' + privatePassword + '@127.0.0.1' + endpoint
  const privateEnvironment = { ...privateMode, HTTPS_PROXY: authenticatedGateway, https_proxy: authenticatedGateway, HTTP_PROXY: differentEnv }
  const privateOrigin = { ...expectedProxy, targetHostname: hostname }
  const privateResolver = { ...expectedProxy, targetHostname: resolverHost }
  let start = proxyCalls.length
  await runIsolated({ ...privateMode, https_proxy: authenticatedGateway }, certificate, 'ready')
  assert.deepEqual(proxyCalls.slice(start), [privateOrigin])

  start = proxyCalls.length
  await runIsolated(privateEnvironment, certificate, 'doh-ready')
  assert.deepEqual(proxyCalls.slice(start), [privateResolver, privateResolver, privateOrigin])
  assert.deepEqual(dnsCalls.sort((a, b) => a.type.localeCompare(b.type)), [
    { type: 'A', valid: true }, { type: 'AAAA', valid: true },
  ])

  start = proxyCalls.length
  await runIsolated(privateEnvironment, certificate, 'doh-unverified')
  assert.equal(proxyCalls.length, start)

  deniedHost = resolverHost
  const imagesBeforeDenial = targetCalls.length
  await runIsolated(privateEnvironment, certificate, 'doh-denied')
  assert.deepEqual(proxyCalls.slice(start), [privateResolver, privateResolver])
  assert.equal(dnsCalls.length, 2)
  assert.equal(targetCalls.length, imagesBeforeDenial)
})
