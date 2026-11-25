import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { connect, createServer as createTcpServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { defineServerPlugin, mountServerPlugin } from '@cordiss/plugin-sdk/host/server'
import { createProxyGateway, proxyDeploymentFromEnv } from '../plugins/proxy-services/gateway.js'
import { pinnedAddress } from '../plugins/proxy-services/gateway-network.js'
import { registerProxySubscriptions } from '../plugins/proxy-services/subscriptions.js'
import { createHost, httpResponse } from '../src/host.js'
import { openPluginState } from '../src/plugin-state.js'

const binary = process.env.CORDISS_TEST_PROXY_ENGINE
const alicePassword = 'fixture-password-for-alice'
const bobPassword = 'fixture-password-for-bobby'
const credentials = (name, password) => 'Basic ' + Buffer.from(name + ':' + password).toString('base64')

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server.address().port
}

function trackServer(cleanups, server) {
  const sockets = new Set()
  server.on('connection', socket => {
    sockets.add(socket)
    socket.on('error', () => socket.destroy())
    socket.once('close', () => sockets.delete(socket))
  })
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy()
    if (server.listening) await new Promise(resolve => server.close(resolve))
  })
  return server
}

async function unusedPort() {
  const reservation = createTcpServer()
  const port = await listen(reservation)
  await new Promise(resolve => reservation.close(resolve))
  return port
}

async function openTunnel(port, path, username, password) {
  const signal = AbortSignal.timeout(10_000)
  const req = request({ hostname: '127.0.0.1', port, method: 'CONNECT', path, agent: false,
    headers: { 'Proxy-Authorization': credentials(username, password) }, signal })
  req.end()
  const [response, socket] = await once(req, 'connect', { signal })
  socket.on('error', () => socket.destroy())
  return [response, socket]
}

async function echoThrough(socket, value) {
  const echoed = once(socket, 'data', { signal: AbortSignal.timeout(4_000) })
  socket.write(Buffer.from([value]))
  const [data] = await echoed
  assert.deepEqual(data, Buffer.from([value]))
}

async function echoEgress(cleanups) {
  const destination = trackServer(cleanups, createTcpServer(socket => socket.pipe(socket)))
  const httpDestination = trackServer(cleanups, createServer((req, res) => {
    assert.equal(req.headers['proxy-authorization'], undefined)
    res.end('fixture ' + req.url)
  }))
  const [destinationPort, httpPort] = await Promise.all([listen(destination), listen(httpDestination)])
  const authority = port => '127.0.0.1:' + port
  const path = authority(destinationPort)
  const httpPath = authority(httpPort)
  const destinations = new Map([[path, destinationPort], [httpPath, httpPort]])
  const egress = trackServer(cleanups, createServer())
  egress.on('connect', (req, client, head) => {
    const port = destinations.get(req.url)
    if (!port) return client.end('HTTP/1.1 400 Bad Request\r\n\r\n')
    const target = connect(port, '127.0.0.1')
    target.on('error', () => client.destroy())
    client.once('close', () => target.destroy())
    target.once('close', () => client.destroy())
    target.once('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) target.write(head)
      client.pipe(target).pipe(client)
    })
  })
  const proxy = { name: 'Loopback egress', type: 'http', server: '127.0.0.1', port: await listen(egress) }
  return { path, httpPath, proxy }
}

async function requestViaProxy(port, target, auth) {
  const req = request({ hostname: '127.0.0.1', port, path: 'http://' + target + '/through', agent: false,
    headers: { 'Proxy-Authorization': auth }, signal: AbortSignal.timeout(8_000) })
  req.end()
  const [response] = await once(req, 'response')
  const chunks = []
  for await (const chunk of response) chunks.push(chunk)
  return [response.statusCode, Buffer.concat(chunks).toString()]
}

async function subscriptionFixture(cleanups, directory, identity, gatewayPort) {
  const state = await openPluginState(directory)
  cleanups.push(() => state.close())
  const host = await createHost({ pluginState: state, allowLoopbackSecureContext: true })
  cleanups.push(() => host.close())
  const origin = 'http://127.0.0.1:' + (await host.listen(0)).port
  host.installActionRoutes({ browserOrigin: origin })
  const permissions = ['plugins:develop', 'device:read']
  let credentialCenter = identity.center
  const center = {
    forPlugin: id => credentialCenter.forPlugin(id),
    personal: type => credentialCenter.personal(type),
    types: () => credentialCenter.types(),
  }
  const personalCredentials = identity.createPersonalCredentials({
    center, canManagePlatform: () => false,
    requireSession(principal) {
      if (principal?.credential?.kind !== 'session') throw new identity.IdentityError('unauthenticated', 401)
      return principal
    },
  })
  cleanups.push(await host.mountPlugin('identity', {
    inject: ['platformRoutes'],
    apply(ctx) {
      for (const { method, path, access, body, maxBodyBytes, handle } of identity.createIdentityRoutes({
        personalCredentials, sessionMatchesOrigin: (principal, value) => principal?.credential?.fixtureOrigin === value,
      }, { origin, resolveRequestOrigin: host.resolveRequestOrigin })) {
        if (path !== 'me/credentials' && path !== 'me/credentials/manage') continue
        ctx.platformRoutes.register(path, { ...access, method, body, maxBodyBytes },
          async (request, { principal, input, params }) => {
            const result = await handle({ request, principal, input, params })
            return httpResponse(result.status, result.body, result.headers)
          })
      }
    },
  }))
  await host.context.use(ctx => {
    ctx.provide('platformCredentials', center)
    ctx.provide('platformAuthenticate', ({ request, credential }) => {
      if (credential !== undefined && credential !== 'session') return null
      const subject = identity.subjects.get(request.headers.cookie)
      return subject && !subject.disabled ? { ...subject, credential: { kind: 'session', fixtureOrigin: origin } } : null
    })
    ctx.provide('platformAuthorize', ({ principal, permission }) => principal.permissions.includes(permission))
  })
  let unmount
  let gateway
  let sessionChecks = 0
  async function mount(newCenter = identity.center) {
    credentialCenter = newCenter
    gateway = createProxyGateway({ endpoint: 'http://127.0.0.1:' + gatewayPort, binary, allowPrivateHosts: true })
    const definition = defineServerPlugin({
      id: 'proxy-services', actions: true,
      async setup(ctx) {
        const subscriptions = await registerProxySubscriptions(ctx, {
          gateway, publicOrigin: origin,
          canAssign: (principal, id) => principal.permissions.includes('identity:subjects:manage') &&
            (id === undefined || identity.subjects.has(id) && !identity.subjects.get(id).disabled),
          allowPrivateNodes: true,
        })
        await gateway.attach(ctx, {
          ...subscriptions,
          authorize(...args) {
            if (args[2]?.audit !== true) sessionChecks++
            return subscriptions.authorize(...args)
          },
        })
      },
    })
    unmount = await mountServerPlugin(host, {
      id: 'proxy-services', version: '1.0.0', sdkVersion: '1.0.0', entries: { backend: 'dist/backend.mjs' }, permissions,
    }, definition, { grants: permissions, credentials: 1 })
  }
  async function stop() {
    await unmount?.()
    unmount = undefined
  }
  cleanups.push(stop)
  function actionResponse(name, input, account = 'owner') {
    return fetch(origin + '/v1/actions/proxy-services.' + name, {
      method: 'POST', signal: AbortSignal.timeout(5_000),
      headers: { 'Content-Type': 'application/json', Cookie: account, Origin: origin },
      body: JSON.stringify({ input }),
    })
  }
  async function action(name, input, account) {
    const response = await actionResponse(name, input, account)
    const body = await response.json()
    assert.equal(response.status, 200, body.error)
    return body.result
  }
  function personal(account, input, requestOrigin = origin) {
    const path = '/v1/plugins/identity/me/credentials' + (input === undefined ? '' : '/manage')
    return fetch(origin + path, {
      method: input === undefined ? 'GET' : 'POST', signal: AbortSignal.timeout(5_000),
      headers: { 'Content-Type': 'application/json', Cookie: account, Origin: requestOrigin },
      ...(input !== undefined && { body: JSON.stringify(input) }),
    })
  }
  return { action, actionResponse, personal, mount, stop, origin, state: state.forPlugin('proxy-services'), ready: id => gateway?.ready([id]),
    sessionChecks: () => sessionChecks }
}

async function verifyCredentialLifecycle(cleanups, directory, identity, reopen) {
  const scope = identity.center.forPlugin('proxy-services')
  const port = await unusedPort()
  const { path, httpPath, proxy } = await echoEgress(cleanups)
  const fixture = await subscriptionFixture(cleanups, directory, identity, port)
  await fixture.mount()
  await fixture.action('source-save', { label: 'Local fixture', kind: 'inline', content: JSON.stringify({ proxies: [proxy] }) })
  const { nodes: [{ id: node }] } = await fixture.action('sources', {})
  await fixture.stop()

  const id = 'g-' + randomBytes(12).toString('hex')
  const legacy = { id, accountId: 'member', label: 'Legacy grant', nodeIds: [node],
    token: 'p-' + randomBytes(32).toString('base64url'), password: randomBytes(32).toString('base64url') }
  const backup = fixture.state.update(root => {
    root.proxySubscriptions.grants.push(legacy)
    return structuredClone(root.proxySubscriptions)
  })
  const legacyUrl = fixture.origin + '/v1/plugins/proxy-services/subscription/' + legacy.token
  await fixture.mount()
  await until(() => fixture.ready(node))

  async function credentialsAt(url) {
    const reply = await fetch(url, { signal: AbortSignal.timeout(5_000) })
    assert.equal(reply.status, 200)
    return (await reply.json()).proxies[0]
  }
  async function connectAs({ username, password }, status) {
    const [response, socket] = await openTunnel(port, path, username, password)
    if (response.statusCode !== 200) socket.destroy()
    assert.equal(response.statusCode, status)
    return socket
  }
  const reveal = { type: 'proxy-subscription', id, operation: 'reveal' }
  assert.equal((await fixture.personal('member', reveal, 'https://untrusted.fixture.invalid')).status, 403)
  async function personalLink() {
    const response = await fixture.personal('member', reveal)
    assert.equal(response.status, 200)
    const { url } = await response.json()
    return url
  }
  const legacyCredential = await credentialsAt(legacyUrl)
  assert.equal((await fixture.action('subscription', { id }, 'member')).url, legacyUrl)
  const member = identity.subjects.get('member')
  member.permissions = []
  assert.equal((await fetch(legacyUrl)).status, 404)
  await connectAs(legacyCredential, 407)
  member.permissions = ['device:read']
  assert.deepEqual(await fixture.action('share-save', { id, accountId: 'member', label: legacy.label, nodeIds: [node] }), { id })
  member.permissions = []
  assert.equal((await fixture.actionResponse('subscriptions', {}, 'member')).status, 403)
  assert.equal((await fixture.actionResponse('subscription', { id }, 'member')).status, 403)
  const listing = await fixture.personal('member')
  assert.equal(listing.status, 200)
  const { credentials: listed } = await listing.json()
  assert.deepEqual(listed.map(({ type, id }) => ({ type, id })), [{ type: 'proxy-subscription', id }])
  assert(!JSON.stringify(listed).includes(legacy.token))
  assert(!JSON.stringify(listed).includes(legacy.password))
  const outsider = await fixture.personal('outsider')
  assert.equal(outsider.status, 200)
  assert.deepEqual((await outsider.json()).credentials, [])
  assert.equal((await fixture.personal('outsider', reveal)).status, 404)
  assert.equal((await fixture.personal('anonymous', reveal)).status, 401)

  const knownUrl = await personalLink()
  assert.equal(knownUrl, legacyUrl)
  assert.deepEqual(await credentialsAt(knownUrl), legacyCredential)
  const bogusGrant = 'g-' + randomBytes(12).toString('hex')
  const bogusLink = fixture.origin + '/v1/plugins/proxy-services/subscription/p-' + randomBytes(32).toString('base64url')
  assert.equal((await fetch(bogusLink)).status, 404)
  await connectAs({ ...legacyCredential, username: bogusGrant }, 407)
  const auth = credentials(legacyCredential.username, legacyCredential.password)
  assert.deepEqual(await requestViaProxy(port, httpPath, auth), [200, 'fixture /through'])
  let original = await connectAs(legacyCredential, 200)
  await echoThrough(original, 1)

  const closedByDisable = once(original, 'close', { signal: AbortSignal.timeout(5_000) })
  member.disabled = true
  assert.equal((await fetch(knownUrl)).status, 404)
  await connectAs(legacyCredential, 407)
  await closedByDisable
  member.disabled = false
  identity.subjects.delete(member.id)
  assert.equal((await fetch(knownUrl)).status, 404)
  await connectAs(legacyCredential, 407)
  identity.subjects.set(member.id, member)
  original = await connectAs(legacyCredential, 200)

  const closedByRotation = once(original, 'close', { signal: AbortSignal.timeout(5_000) })
  await fixture.action('share-rotate', { id })
  await closedByRotation
  assert.equal((await fetch(legacyUrl)).status, 404)
  await connectAs(legacyCredential, 407)
  const rotatedUrl = await personalLink()
  const rotated = await credentialsAt(rotatedUrl)
  const existing = await connectAs(rotated, 200)
  await echoThrough(existing, 2)

  scope.revokeBatch([{ type: 'proxy-subscription', id }])
  assert.equal((await fetch(rotatedUrl)).status, 404)
  const checksAfterLinkRevocation = fixture.sessionChecks()
  await until(() => fixture.sessionChecks() > checksAfterLinkRevocation)
  await echoThrough(existing, 3)
  const newer = await connectAs(rotated, 200)
  await echoThrough(newer, 4)

  const ended = [existing, newer].map(socket => once(socket, 'close', { signal: AbortSignal.timeout(5_000) }))
  scope.revokeBatch([{ type: 'proxy-connect', id }])
  await Promise.all(ended)
  await connectAs(rotated, 407)

  // Restore the subscription store without rolling back the central identity store.
  await fixture.stop()
  // Restore the old account permission too so a failed check cannot mask a revived credential.
  member.permissions = ['device:read']
  fixture.state.update(root => { root.proxySubscriptions = backup })
  await fixture.mount(reopen())
  await connectAs(legacyCredential, 407)
  await connectAs(rotated, 407)
  assert.equal((await fetch(legacyUrl)).status, 404)
  assert.equal((await fetch(rotatedUrl)).status, 404)
}

test('explicit proxy grant works without device permission and separately revokes the link and live forwarding', {
  skip: !binary, timeout: 45_000,
}, async t => {
  const { createCredentialCenter, credentialCenterSchema } = await import('../plugins/identity/src/credential-center.js')
  const { createPersonalCredentials } = await import('../plugins/identity/src/personal-credentials.js')
  const { createIdentityRoutes } = await import('../plugins/identity/src/http.js')
  const { IdentityError } = await import('../plugins/identity/src/errors.js')
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-gateway-credentials-'))
  const databasePath = join(directory, 'identity.sqlite')
  const subjects = new Map([
    ['owner', { id: 'owner', kind: 'user', permissions: ['device:read', 'plugins:develop', 'identity:subjects:manage'], groupIds: [] }],
    ['member', { id: 'member', kind: 'user', permissions: ['device:read'], groupIds: [] }],
    ['outsider', { id: 'outsider', kind: 'user', permissions: [], groupIds: [] }],
  ])
  const cleanups = [() => rm(directory, { recursive: true, force: true })]
  let db
  cleanups.push(() => db?.close())
  t.after(async () => {
    const failures = []
    for (const cleanup of cleanups.reverse()) {
      try { await cleanup() } catch (error) { failures.push(error) }
    }
    if (failures.length) throw new AggregateError(failures)
  })
  function open(create = false) {
    db?.close()
    db = new DatabaseSync(databasePath)
    if (create) db.exec(credentialCenterSchema)
    return createCredentialCenter({ db, subject: id => subjects.get(id), databasePath })
  }
  await verifyCredentialLifecycle(cleanups, directory, {
    center: open(true), subjects, createPersonalCredentials, createIdentityRoutes, IdentityError,
  }, open)
})

async function until(predicate) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (predicate()) return
    await delay(50)
  }
  assert.fail('The expected gateway state did not arrive')
}

test('gateway requires a secured explicit external deployment and pins only public destinations by default', async () => {
  assert.equal(proxyDeploymentFromEnv({}).gatewayConfig, undefined)
  assert.throws(() => proxyDeploymentFromEnv({ CORDISS_PROXY_SUBSCRIPTION_ORIGIN: 'http://external.invalid' }))
  assert.throws(() => createProxyGateway({ endpoint: 'http://external.invalid', binary: '/test/path' }))
  assert.throws(() => createProxyGateway({ endpoint: 'https://external.invalid', binary: '/test/path', bindHost: '0.0.0.0' }))
  assert.throws(() => createProxyGateway({ endpoint: 'https://external.invalid', binary: 'relative-path' }))
  const gateway = createProxyGateway({ endpoint: 'https://external.invalid:9443', binary: '/test/path' })
  assert.deepEqual(gateway.describe({ label: 'Fixture', username: 'alice', password: alicePassword }), {
    name: 'Fixture', type: 'http', server: 'external.invalid', port: 9443, tls: true, username: 'alice', password: alicePassword,
  })
  const signal = new AbortController().signal
  for (const value of ['localhost', '127.0.0.1', '169.254.169.254', '10.0.0.2', '::1', '::ffff:7f00:1', 'fc00::1', '64:ff9b::a00:1']) {
    await assert.rejects(pinnedAddress(value, signal), /address_denied/)
  }
  assert.equal(await pinnedAddress('9.9.9.9', signal), '9.9.9.9')
  assert.equal(await pinnedAddress('2606:4700::1111', signal), '2606:4700::1111')
})

test('loopback gateway forwards through distinct real Mihomo egress routes and enforces live grants', {
  skip: !binary, timeout: 30_000,
}, async t => {
  const open = []
  t.after(async () => { for (const cleanup of open.reverse()) await cleanup() })

  const destination = trackServer(open, createServer((req, res) => {
    assert.equal(req.headers['proxy-authorization'], undefined)
    res.end('real fixture ' + req.url)
  }))
  const destinationPort = await listen(destination)
  const path = '127.0.0.1:' + destinationPort
  const hits = []
  let firstUnavailable = false
  async function outbound(label) {
    const server = trackServer(open, createServer())
    server.on('connect', (req, client, head) => {
      assert.equal(req.url, path)
      if (req.headers['proxy-authorization'] !== credentials('upstream', 'fixture-egress-password')) {
        client.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
        return
      }
      hits.push(label)
      if (label === 'first' && firstUnavailable) {
        client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
        return
      }
      const target = connect(destinationPort, '127.0.0.1')
      target.on('error', () => client.destroy())
      client.once('close', () => target.destroy())
      target.once('connect', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length) target.write(head)
        client.pipe(target).pipe(client)
      })
    })
    return { id: label, proxy: {
      type: 'http', server: '127.0.0.1', port: await listen(server), username: 'upstream', password: 'fixture-egress-password',
    } }
  }
  const nodes = [await outbound('first'), await outbound('second')]
  const port = await unusedPort()
  const gateway = createProxyGateway({ endpoint: 'http://127.0.0.1:' + port, binary, allowPrivateHosts: true })
  let onChange
  let aliceEnabled = true
  let bobEnabled = true
  const ctx = { effect(factory) { open.push(factory()) } }
  await gateway.attach(ctx, {
    subscribe(listener) { onChange = listener; return () => { onChange = undefined } },
    snapshot: () => ({ nodes, pools: [{ id: 'alice' }, { id: 'bob' }] }),
    authorize(name, password) {
      if (aliceEnabled && name === 'alice' && password === alicePassword) return { id: 'alice', routes: ['first', 'second'] }
      if (bobEnabled && name === 'bob.second' && password === bobPassword) return { id: 'bob', routes: ['second'] }
      return null
    },
  })
  await until(() => gateway.ready(['first', 'second']))

  const get = auth => requestViaProxy(port, path, auth)

  assert.equal((await get(credentials('alice', bobPassword)))[0], 407)
  assert.deepEqual(hits, [])
  for (let i = 0; i < 4; i++) assert.deepEqual(await get(credentials('alice', alicePassword)), [200, 'real fixture /through'])
  assert.deepEqual(hits, ['first', 'second', 'first', 'second'])
  assert.deepEqual(await get(credentials('bob.second', bobPassword)), [200, 'real fixture /through'])
  assert.equal(hits.at(-1), 'second')

  firstUnavailable = true
  assert.deepEqual(await get(credentials('alice', alicePassword)), [200, 'real fixture /through'])
  assert(hits.slice(5, -1).includes('first'))
  assert.equal(hits.at(-1), 'second')
  const [response, socket] = await openTunnel(port, path, 'alice', alicePassword)
  assert.equal(response.statusCode, 200)
  const closed = once(socket, 'close')
  aliceEnabled = false
  onChange()
  await closed
  assert.equal((await get(credentials('alice', alicePassword)))[0], 407)

  const [secondResponse, secondSocket] = await openTunnel(port, path, 'bob.second', bobPassword)
  assert.equal(secondResponse.statusCode, 200)
  const secondClosed = once(secondSocket, 'close')
  bobEnabled = false
  await secondClosed
  assert.equal((await get(credentials('bob.second', bobPassword)))[0], 407)
})
