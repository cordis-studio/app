import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { connect, createServer as createTcpServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { defineServerPlugin, mountServerPlugin } from '@cordiss/plugin-sdk/host/server'
import { createCredentialCenter, credentialCenterSchema } from '../plugins/identity/src/credential-center.js'
import { createPersonalCredentials } from '../plugins/identity/src/personal-credentials.js'
import { createProxyGateway } from '../plugins/proxy-services/gateway.js'
import { isPublicProxyAddress, normalizeSourceUrl, parseProxySource, resolvePublicAddresses } from '../plugins/proxy-services/proxy-source.js'
import { registerProxySubscriptions } from '../plugins/proxy-services/subscriptions.js'
import { createHost } from '../src/host.js'
import { openPluginState } from '../src/plugin-state.js'

const alpha = { name: 'Upstream Alpha', type: 'http', server: 'first.fixture.net', port: 443, username: 'upstream-user', password: 'fixture-origin-alpha' }
const beta = { name: 'Upstream Beta', type: 'socks5', server: 'second.fixture.net', port: 1080, password: 'fixture-origin-beta' }
const content = (...proxies) => JSON.stringify({ proxies })
const owner = ['device:read', 'plugins:develop']
const accounts = new Map([
  ['owner', [...owner, 'identity:subjects:manage']],
  ['manager', owner], ['anne', ['device:read']], ['mila', ['device:read']],
])
const manifest = {
  id: 'proxy-services', version: '1.0.1', sdkVersion: '1.0.0', entries: { backend: 'dist/backend.mjs' }, permissions: owner,
}

async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-proxy-subscriptions-'))
  const state = await openPluginState(directory)
  const pluginState = options.beforeCommit ? {
    forPlugin(id) {
      const store = state.forPlugin(id)
      return {
        read: store.read,
        update(transaction) {
          return store.update(draft => {
            const result = transaction(draft)
            options.beforeCommit(draft)
            return result
          })
        },
      }
    },
  } : state
  const databasePath = join(directory, 'identity.sqlite')
  const db = new DatabaseSync(databasePath)
  db.exec(credentialCenterSchema)
  const enabled = new Map(accounts)
  const center = createCredentialCenter({
    db, databasePath,
    subject: id => enabled.has(id) ? { id, kind: 'user', permissions: enabled.get(id), groupIds: [] } : null,
  })
  const scope = center.forPlugin('proxy-services')
  const host = await createHost({ pluginState, allowLoopbackSecureContext: true })
  const address = await host.listen(0)
  const origin = `http://127.0.0.1:${address.port}`
  host.installActionRoutes({ browserOrigin: origin })
  await host.context.use(ctx => {
    ctx.provide('platformCredentials', { forPlugin: issuer => ({ ...center.forPlugin(issuer), version: 1 }) })
    ctx.provide('platformAuthenticate', ({ request, credential }) => {
      const username = credential === 'api-key' ? 'owner' : request.headers.cookie
      return enabled.has(username) ? { id: username, kind: 'user', permissions: enabled.get(username), credential: { kind: credential } } : null
    })
    ctx.provide('platformAuthorize', ({ principal, permission }) => principal.permissions.includes(permission))
  })
  const gateway = options.gateway ?? {
    ready: options.ready ?? (() => true),
    describe: ({ label, username, password }) => ({ name: label, type: 'http', server: 'gateway.fixture.net', port: 8443, tls: true, username, password }),
  }
  let runtime
  const canAssign = (principal, account) => {
    if (!principal.permissions.includes('identity:subjects:manage') && !principal.permissions.includes('identity:keys:manage')) throw new Error('forbidden')
    return account === undefined || enabled.has(account)
  }
  const backend = defineServerPlugin({ id: 'proxy-services', actions: true, async setup(ctx) {
    runtime = await registerProxySubscriptions(ctx, {
      gateway, publicOrigin: origin, canAssign, ...(options.subscriptionOptions ?? {}),
    })
    if (options.gateway) await gateway.attach(ctx, runtime)
  } })
  const mount = () => mountServerPlugin(host, manifest, backend, {
    grants: owner,
    ...(options.withCredentials !== false && { credentials: 1 }),
  })
  let unmount = await mount()
  t.after(async () => {
    await unmount?.()
    await host.close()
    db.close()
    state.close()
    await rm(directory, { recursive: true, force: true })
  })
  async function action(name, input = {}, identity = 'owner', headers = {}) {
    const response = await fetch(origin + '/v1/actions/proxy-services.' + name, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json', Cookie: identity, ...headers },
      body: JSON.stringify({ input }),
    })
    return { status: response.status, body: await response.json() }
  }
  async function call(...args) {
    const { status, body } = await action(...args)
    assert.equal(status, 200, JSON.stringify(body))
    return body.result
  }
  return {
    action, call, origin, directory, enabled, scope, center, runtime: () => runtime,
    store: state.forPlugin('proxy-services'),
    async restart() {
      await unmount()
      unmount = await mount()
    },
    async dispose() {
      await unmount()
      unmount = null
    },
  }
}

test('remote address policy rejects private, reserved and IPv4-mapped addresses', () => {
  for (const host of ['127.0.0.1', '169.254.169.254', '10.20.30.42', '100.64.0.1', '192.168.1.1',
    '198.18.10.42', '192.0.2.1', '::1', 'fc00::1', 'fe80::1', '64:ff9b::7f00:1', '::ffff:127.0.0.1', '2002:7f00:1::1',
  ]) assert.equal(isPublicProxyAddress(host), false, host)
  for (const host of ['1.1.1.1', '8.8.8.8', '2606:4700:4700::1111']) assert.equal(isPublicProxyAddress(host), true, host)
  for (const url of ['http://fixture.net', 'https://localhost', 'https://2130706433', 'https://[::ffff:127.0.0.1]',
    'https://service.local', 'https://user:pass@fixture.net', 'https://fixture.net/sub#a', 'file:///etc/passwd']) {
    assert.throws(() => normalizeSourceUrl(url), { code: 'invalid_input' })
  }
})

test('a trusted local DNS controller can resolve fake-IP answers without admitting private addresses', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-real-dns-'))
  const socketPath = join(directory, 'dns.sock')
  let queries = 0
  const controller = createServer((req, res) => {
    queries++
    assert.equal(req.headers.authorization, 'Bearer fixture-dns-token')
    const url = new URL(req.url, 'http://localhost')
    const privateAnswer = url.searchParams.get('name') === 'private.fixture.net'
    const answer = url.searchParams.get('type') === 'A' ? [{ type: 1, data: privateAnswer ? '127.0.0.1' : '8.8.8.8' }] : []
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ Status: 0, Answer: answer }))
  })
  controller.listen(socketPath); await once(controller, 'listening')
  t.after(async () => { await new Promise(resolve => controller.close(resolve)); await rm(directory, { recursive: true, force: true }) })
  const options = { socketPath, token: 'fixture-dns-token', lookupHost: async () => [{ address: '198.18.0.1', family: 4 }] }
  assert.deepEqual(await resolvePublicAddresses('fixture.net', AbortSignal.timeout(2000), options), [{ address: '8.8.8.8', family: 4 }])
  await assert.rejects(resolvePublicAddresses('private.fixture.net', AbortSignal.timeout(2000), options))
  const before = queries
  await assert.rejects(resolvePublicAddresses('fixture.net', AbortSignal.timeout(2000), { ...options,
    lookupHost: async () => [{ address: '127.0.0.1', family: 4 }] }))
  assert.equal(queries, before, 'Ordinary private DNS answers cannot be bypassed through the fallback')
  await assert.rejects(resolvePublicAddresses('fixture.net', AbortSignal.timeout(2000), { ...options, socketPath: undefined }))
})

test('parser extracts bounded canonical proxy descriptors, with no runtime directives or opaque transport options', () => {
  const mixed = JSON.stringify({
    'external-controller': '0.0.0.0:9090', tun: { enable: true }, 'proxy-providers': { input: { url: 'https://fixture.net/b' } },
    proxies: [
      { ...alpha, udp: true },
      { ...beta, 'dialer-proxy': 'DIRECT' },
      { ...beta, name: 'loopback', server: '127.0.0.1' },
      { ...beta, name: 'anonymous', tls: true, 'skip-cert-verify': true },
      { ...beta, name: 'bad-port', port: 65536 },
    ],
  })
  const { nodes, skipped } = parseProxySource(mixed)
  assert.deepEqual(nodes, [{ name: alpha.name, type: 'http', proxy: { ...alpha, udp: false } }])
  assert.equal(skipped, 4)
  for (const invalid of ['proxies: &p [{name: first, type: http, server: fixture.net, port: 80}]',
    'proxies: []\nproxies: []',
    'proxies: [!special {name: first, type: http, server: fixture.net, port: 80}]',
    content(alpha, { ...beta, name: alpha.name }),
  ]) assert.throws(() => parseProxySource(invalid), { code: 'source_invalid' })
  assert.deepEqual(parseProxySource(mixed, { previewOnly: true }).nodes[0], { name: alpha.name, type: 'http' })
})

test('plain and base64 subscription links import supported nodes without silently accepting unsafe options', () => {
  const links = [
    'vless://12345678-1234-1234-1234-123456789abc@vless.fixture.net:443?security=reality&type=tcp&encryption=none&flow=xtls-rprx-vision&fp=chrome&pbk=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&sid=0123456789abcdef&sni=server.fixture.net&insecure=0#VLESS',
    'hysteria2://fixture-secret@hy.fixture.net:443?sni=server.fixture.net&insecure=false&mport=2000-3000&pinSHA256=' + 'a'.repeat(64) + '#Hysteria',
    'vless://12345678-1234-1234-1234-123456789abc@bad.fixture.net:443?security=tls&insecure=1#Unverified',
    'vless://12345678-1234-1234-1234-123456789abc@bad.fixture.net:443?security=tls&unknownOption=1#Unsupported',
    'ssr://unsupported',
  ]
  for (const input of [links.join('\n'), Buffer.from(links.join('\n')).toString('base64')]) {
    const result = parseProxySource(input)
    assert.deepEqual(result.nodes.map(node => node.name), ['VLESS', 'Hysteria'])
    assert.equal(result.skipped, 3)
    assert.equal(result.insecureSkipped, 1)
    assert.equal(result.nodes[0].proxy['reality-opts']['short-id'], '0123456789abcdef')
    assert.equal(result.nodes[1].proxy.mport, '2000-3000')
    assert.equal(result.nodes[1].proxy.fingerprint, 'a'.repeat(64))
    const opted = parseProxySource(input, { allowInsecureTls: true })
    assert.equal(opted.nodes.length, 3)
    assert.equal(opted.nodes[2].proxy['skip-cert-verify'], true)
  }
})

test('subscription links preserve supported Trojan, VMess and Shadowsocks options', () => {
  const vmess = Buffer.from(JSON.stringify({ v: '2', ps: 'VMess', add: 'vmess.fixture.net', port: '443',
    id: '12345678-1234-1234-1234-123456789abc', aid: '0', net: 'ws', type: 'none',
    host: 'server.fixture.net', path: '/ws', tls: 'tls', sni: 'server.fixture.net' })).toString('base64')
  const auth = Buffer.from('aes-128-gcm:fixture-password').toString('base64url')
  const authority = Buffer.from('aes-256-gcm:legacy-password@legacy.fixture.net:443').toString('base64')
  const result = parseProxySource([
    'trojan://fixture-password@trojan.fixture.net:443?sni=server.fixture.net&type=tcp#Trojan',
    `vmess://${vmess}`,
    `ss://${auth}@ss.fixture.net:443#SS`,
    `ss://${authority}#Legacy`,
    'ss://aes-128-gcm:plain-password@plain.fixture.net:443#Plain',
    `ss://${auth}@ss.fixture.net:443?plugin=unsupported#Unsupported`,
  ].join('\n'))
  assert.deepEqual(result.nodes.map(node => node.name), ['Trojan', 'VMess', 'SS', 'Legacy', 'Plain'])
  assert.equal(result.skipped, 1)
  assert.equal(result.nodes[0].proxy.sni, 'server.fixture.net')
  assert.equal(result.nodes[1].proxy['ws-opts'].headers.Host, 'server.fixture.net')
  assert.equal(result.nodes[2].proxy.password, 'fixture-password')
  assert.equal(result.nodes[3].proxy.password, 'legacy-password')
  assert.equal(result.nodes[4].proxy.password, 'plain-password')
})

test('pasting the same subscription URL twice does not create or overwrite a source', async t => {
  let fetched = 0
  const { call } = await fixture(t, { subscriptionOptions: { fetcher: async () => { fetched++; return content(alpha) } } })
  const first = await call('source-save', { kind: 'url', label: 'Original', url: 'https://fixture.net/sub?token=fixture', intervalMinutes: 60 })
  const again = await call('source-save', { kind: 'url', label: 'Other', url: 'https://fixture.net/sub?token=fixture', intervalMinutes: 0 })
  assert.deepEqual(again, first)
  const listing = await call('sources')
  assert.equal(listing.sources.length, 1)
  assert.equal(listing.sources[0].label, 'Original')
  assert.equal(listing.sources[0].intervalMinutes, 60)
  assert.equal(fetched, 1)
})

test('unsafe TLS requires explicit source opt-in and bounded Hysteria2 port ranges', () => {
  const unsafe = { name: 'Unverified', type: 'trojan', server: 'fixture.net', port: 443,
    password: 'fixture-password', 'skip-cert-verify': true }
  const hopping = { name: 'Hopping', type: 'hysteria2', server: 'fixture.net', port: 443,
    password: 'fixture-password', ports: '1000-2000,3000', mport: '1000-2000,3000', 'skip-cert-verify': false }
  const safe = parseProxySource(content(alpha, unsafe, hopping))
  assert.deepEqual(safe.nodes.map(node => node.name), [alpha.name, hopping.name])
  assert.equal(safe.insecureSkipped, 1)
  const opted = parseProxySource(content(alpha, unsafe, hopping), { allowInsecureTls: true })
  assert.equal(opted.nodes.length, 3)
  assert.equal(opted.nodes.find(node => node.name === unsafe.name).proxy['skip-cert-verify'], true)
  assert.equal(opted.insecureSkipped, 0)
  assert.equal(parseProxySource(content(alpha, { ...hopping, ports: '3000-1000' })).skipped, 1)
})

test('source TLS choice is applied to refresh and removing it revokes unsafe routes', async t => {
  const insecure = { name: 'Unverified', type: 'trojan', server: 'fixture.net', port: 443,
    password: 'fixture-password', 'skip-cert-verify': true }
  let now = 1_000_000
  const { call, runtime } = await fixture(t, { subscriptionOptions: {
    clock: () => now, refreshCheckMs: 20, fetcher: async () => content(alpha, insecure),
  } })
  const source = await call('source-save', { label: 'Automatic', kind: 'url', url: 'https://fixture.net/sub', intervalMinutes: 5 })
  let listing = await call('sources')
  assert.equal(listing.nodes.length, 1)
  assert.equal(listing.sources[0].insecureSkipped, 1)
  await call('source-save', { ...source, label: 'Automatic', kind: 'url', intervalMinutes: 5, allowInsecureTls: true })
  for (let attempt = 0; attempt < 100; attempt++) {
    listing = await call('sources')
    if (listing.nodes.length === 2) break
    await delay(20)
  }
  assert.equal(listing.sources[0].allowInsecureTls, true)
  assert.equal(listing.nodes.filter(node => node.insecureTls).length, 1)
  const unsafeNode = listing.nodes.find(node => node.insecureTls)
  const grant = await call('share-save', { label: 'Shared', accountId: 'anne', nodeIds: [unsafeNode.id] })
  assert.equal(runtime().snapshot().nodes.length, 1)
  await call('source-save', { ...source, label: 'Automatic', kind: 'url', intervalMinutes: 5, allowInsecureTls: false })
  assert.equal(runtime().snapshot().nodes.length, 0)
  assert.deepEqual((await call('sharing')).grants.find(item => item.id === grant.id).nodeIds, [])
  now += 6 * 60_000
  await delay(80)
  listing = await call('sources')
  assert.equal(listing.sources[0].allowInsecureTls, false)
  assert.equal(listing.sources[0].insecureSkipped, 1)
  assert.equal(listing.nodes.some(node => node.insecureTls), false)
})

test('aggregate sources into isolated grants, publish only gateway credentials, and withdraw access through a real hosted route', async t => {
  const { action, call, origin, directory, enabled, runtime, restart, dispose } = await fixture(t)
  const importNode = (label, node) => call('source-save', { kind: 'inline', label, content: content(node) })
  assert.equal((await action('source-save', { kind: 'inline', label: 'First', content: content(alpha) }, 'anne')).status, 403)
  assert.equal((await action('sources', {}, 'owner', { Origin: 'https://untrusted.fixture.net' })).status, 403)
  assert.equal((await action('sources', {}, 'owner', { Authorization: 'Bearer fixture-key' })).status, 404)
  const first = await importNode('First', alpha)
  const second = await importNode('Second', beta)
  const inventory = await call('sources')
  assert.equal(inventory.sources.length, 2)
  assert.doesNotMatch(JSON.stringify(inventory), /fixture-origin|fixture\.net|upstream-user/)
  const [nodeA, nodeB] = inventory.nodes.map(node => node.id)
  const method = { label: 'Household', accountId: 'anne', nodeIds: [nodeA, nodeB] }
  assert.equal((await action('share-save', { ...method, accountId: 'ghost' })).status, 400)
  const grant = await call('share-save', method)
  const other = await call('share-save', { label: 'Other', accountId: 'mila', nodeIds: [nodeB] })
  const obscured = await call('sharing', {}, 'manager')
  assert(obscured.grants.every(entry => !Object.hasOwn(entry, 'accountId')))
  assert.equal((await action('share-save', method, 'manager')).status, 403)
  assert.equal((await action('sharing', {}, 'anne')).status, 403)
  assert.deepEqual((await call('subscriptions', {}, 'anne')).subscriptions.map(item => item.id), [grant.id])
  assert.deepEqual((await call('subscriptions', {}, 'mila')).subscriptions.map(item => item.id), [other.id])
  assert.equal((await action('subscription', grant, 'owner')).status, 403)
  assert.equal((await action('subscription', grant, 'mila')).status, 403)
  const { url } = await call('subscription', grant, 'anne')
  assert.match(url.slice(origin.length), /^\/v1\/plugins\/proxy-services\/subscription\/p-[a-zA-Z0-9_-]{43}$/)
  const response = await fetch(url)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(response.headers.get('content-type'), 'text/yaml; charset=utf-8')
  const bytes = await response.text()
  assert.doesNotMatch(bytes, /Upstream|fixture-origin|first\.fixture|second\.fixture|upstream-user/)
  const published = JSON.parse(bytes)
  assert.equal(published.proxies[0].name, 'Load balance')
  assert(published.proxies.slice(1).every(proxy => /^Proxy [a-f0-9]{10}$/.test(proxy.name)))
  assert(published.rules.includes('MATCH,CordisS Proxy'))
  assert(published.proxies.every(proxy => proxy.server === 'gateway.fixture.net' && proxy.tls))
  const [pool, pinA, pinB] = published.proxies
  assert(pool.password !== url.split('/').at(-1).slice(2))
  assert.deepEqual(runtime().authorize(pool.username, pool.password), { id: grant.id, routes: [nodeA, nodeB] })
  assert.deepEqual(runtime().authorize(pinA.username, pinA.password), { id: grant.id, routes: [nodeA] })
  assert.equal(runtime().authorize(pool.username, 'a'.repeat(43)), null)
  assert.equal(runtime().authorize(other.id + '.' + nodeA, pinA.password), null)
  assert.deepEqual(runtime().snapshot().pools, [{ id: grant.id, nodes: [nodeA, nodeB] }])

  // Encrypted host state keeps upstream credentials and bearer link material out of the database plaintext.
  const wal = await readFile(join(directory, 'plugin-state', 'state.sqlite-wal'))
  assert(!wal.includes(Buffer.from(alpha.password)))
  assert(!wal.includes(Buffer.from(pool.password)))
  assert(!wal.includes(Buffer.from(url.split('/').at(-1))))
  await restart()
  assert.deepEqual(await call('subscription', grant, 'anne'), { url })
  assert.deepEqual(runtime().authorize(pool.username, pool.password), { id: grant.id, routes: [nodeA, nodeB] })

  await call('source-remove', first)
  assert.equal(runtime().authorize(pinA.username, pinA.password), null)
  assert.deepEqual(runtime().authorize(pinB.username, pinB.password), { id: grant.id, routes: [nodeB] })
  assert.deepEqual((await (await fetch(url)).json()).proxies, [pinB])
  const otherLink = await call('subscription', other, 'mila')
  const [otherPin] = (await (await fetch(otherLink.url)).json()).proxies
  assert.notEqual(otherPin.name, pinB.name)
  assert.notEqual(otherPin.username.split('.')[1], pinB.username.split('.')[1])
  enabled.delete('anne')
  assert.equal(runtime().authorize(pinB.username, pinB.password), null)
  assert.equal((await fetch(url)).status, 404)
  enabled.set('anne', ['device:read'])
  await call('share-rotate', grant)
  assert.equal(runtime().authorize(pinB.username, pinB.password), null)
  assert.equal((await fetch(url)).status, 404)
  const renewed = await call('subscription', grant, 'anne')
  assert.notEqual(renewed.url, url)
  const [rotated] = (await (await fetch(renewed.url)).json()).proxies
  let notices = 0
  runtime().subscribe(() => { notices++ })
  await call('share-revoke', grant)
  assert.equal(notices, 1)
  assert.equal(runtime().authorize(rotated.username, rotated.password), null)
  assert.equal((await fetch(renewed.url)).status, 404)
  assert.equal((await fetch((await call('subscription', other, 'mila')).url)).status, 200)
  await call('source-remove', second)
  assert.deepEqual(runtime().snapshot(), { nodes: [], pools: [] })
  await dispose()
  assert.equal((await action('sources')).status, 404)
})

test('adopts an existing pair without changing links or route aliases and fails closed without the credential scope', async t => {
  let ready = true
  const options = { withCredentials: true, ready: () => ready }
  const { action, call, origin, scope, center, enabled, store, restart, runtime } = await fixture(t, options)
  await call('source-save', { kind: 'inline', label: 'Legacy', content: content(alpha) })
  const [node] = (await call('sources')).nodes
  const id = 'g-' + '9'.repeat(24)
  const token = 'p-' + randomBytes(32).toString('base64url')
  const password = randomBytes(32).toString('base64url')
  const alias = createHmac('sha256', password).update(node.id).digest('hex').slice(0, 32)
  const url = origin + '/v1/plugins/proxy-services/subscription/' + token
  const oldGrant = { id, accountId: 'anne', label: 'Legacy', nodeIds: [node.id], token, password }
  store.update(draft => { draft.proxySubscriptions.grants.push(oldGrant) })
  enabled.set('anne', [])
  await restart()
  assert.equal((await fetch(url)).status, 404)
  assert.equal(runtime().authorize(id + '.' + alias, password), null)
  enabled.set('anne', ['device:read'])
  assert((await call('subscription', { id }, 'anne')).url === url)
  const identity = accountId => ({ id: accountId, kind: 'user', permissions: enabled.get(accountId), credential: { kind: 'session' } })
  const personal = center.personal('proxy-subscription')
  assert.deepEqual(personal.actions, ['reveal'])
  assert.equal(personal.canIssue(), false)
  assert.equal(center.personal('proxy-connect'), undefined)
  const personalCenter = createPersonalCredentials({ center, requireSession: actor => actor, canManagePlatform: () => false })
  const reveal = { type: 'proxy-subscription', id, operation: 'reveal' }
  const listing = personalCenter.list(identity('anne'))
  assert.deepEqual(listing.credentials.map(row => [row.type, row.id]), [['proxy-subscription', id]])
  assert(!JSON.stringify(listing).includes(token) && !JSON.stringify(listing).includes(password))
  assert((await personalCenter.manage(identity('anne'), reveal)).url === url)
  await assert.rejects(personalCenter.manage(identity('mila'), reveal), { code: 'credential_not_found' })
  await assert.rejects(personalCenter.manage(identity('anne'), { ...reveal, operation: 'revoke' }), { code: 'forbidden' })
  const response = await fetch(url)
  assert.equal(response.status, 200)
  const [pin] = (await response.json()).proxies
  assert(pin.username === id + '.' + alias)
  assert(pin.password === password)
  assert(!Object.hasOwn(store.read().proxySubscriptions.grants[0], 'password'))
  assert(!Object.hasOwn(store.read().proxySubscriptions.grants[0], 'token'))
  assert.deepEqual(runtime().authorize(pin.username, password, { audit: true }), { id, routes: [node.id] })
  const [download] = scope.usage('proxy-subscription', id).events
  assert.equal(download.operation, 'download')
  assert.equal(download.status, 200)
  ready = false
  assert.equal((await fetch(url)).status, 503)
  assert.deepEqual(scope.usage('proxy-subscription', id).events.map(event => event.status), [503, 200, 404])
  ready = true
  assert.equal(scope.usage('proxy-connect', id).events[0].operation, 'connect')
  assert.equal(scope.resolve('proxy-connect', token), null)
  assert.equal(scope.resolve('proxy-subscription', password), null)

  enabled.set('anne', [])
  await assert.rejects(personalCenter.manage(identity('anne'), reveal), { code: 'forbidden' })
  assert.equal((await fetch(url)).status, 404)
  assert.equal(runtime().authorize(pin.username, password), null)
  enabled.set('anne', ['device:read'])

  store.update(draft => { draft.proxySubscriptions.grants[0] = oldGrant })
  options.withCredentials = false
  await restart()
  assert.equal((await action('sources')).status, 200)
  assert.equal((await fetch(url)).status, 404)
  assert.equal(runtime().authorize(pin.username, password), null)

  options.withCredentials = true
  await restart()
  assert.equal((await fetch(url)).status, 200)
  await call('share-revoke', { id })
  store.update(draft => { draft.proxySubscriptions.grants.push(oldGrant) })
  await restart()
  assert.equal((await fetch(url)).status, 404)
  assert.equal(runtime().authorize(pin.username, password), null)
  assert(scope.get('proxy-subscription', id).revokedAt !== null)
  assert(scope.get('proxy-connect', id).revokedAt !== null)
  assert.equal(scope.usage('proxy-subscription', id).events[0].operation, 'revoke')
  assert.equal(scope.usage('proxy-connect', id).events[0].operation, 'revoke')
})

test('an active account without plugin access can use only its own explicit proxy grant', async t => {
  const { action, call, center, enabled, runtime } = await fixture(t)
  enabled.set('ordinary', [])
  enabled.set('outsider', [])
  const principal = id => ({ id, kind: 'user', permissions: [], credential: { kind: 'session' } })
  const personal = createPersonalCredentials({ center, requireSession: actor => actor, canManagePlatform: () => false })
  assert.deepEqual(personal.list(principal('ordinary')).credentials, [])
  await call('source-save', { kind: 'inline', label: 'Public pool', content: content(alpha, beta) })
  const [allowed, excluded] = (await call('sources')).nodes
  const group = await call('node-group-save', { label: 'One route', nodeIds: [allowed.id] })
  const input = { label: 'Shared', accountId: 'ordinary', groupId: group.id }
  assert.equal((await action('share-save', input, 'manager')).status, 403)
  const grant = await call('share-save', input)
  const reveal = { type: 'proxy-subscription', id: grant.id, operation: 'reveal' }
  assert.deepEqual(personal.list(principal('ordinary')).credentials.map(item => item.id), [grant.id])
  assert.deepEqual(personal.list(principal('outsider')).credentials, [])
  await assert.rejects(personal.manage(principal('outsider'), reveal), { code: 'credential_not_found' })
  for (const name of ['subscriptions', 'subscription', 'sharing', 'share-revoke']) {
    assert.equal((await action(name, name === 'subscriptions' || name === 'sharing' ? {} : grant, 'ordinary')).status, 403)
  }

  const { url } = await personal.manage(principal('ordinary'), reveal)
  const response = await fetch(url)
  assert.equal(response.status, 200)
  const [proxy] = (await response.json()).proxies
  const authorization = runtime().authorize(proxy.username, proxy.password)
  assert.deepEqual(authorization, { id: grant.id, routes: [allowed.id] })
  assert(!authorization.routes.includes(excluded.id))

  enabled.delete('ordinary')
  await assert.rejects(personal.manage(principal('ordinary'), reveal), { code: 'forbidden' })
  assert.equal((await fetch(url)).status, 404)
  assert.equal(runtime().authorize(proxy.username, proxy.password), null)
  enabled.set('ordinary', [])
  assert.equal((await fetch(url)).status, 200)
  await call('share-revoke', grant)
  assert.equal((await fetch(url)).status, 404)
  assert.equal(runtime().authorize(proxy.username, proxy.password), null)
})

test('failed assignment persistence cannot leave usable gateway credentials', async t => {
  let failGrant = false
  const { action, call, scope, runtime } = await fixture(t, {
    beforeCommit(draft) {
      if (failGrant && draft.proxySubscriptions.grants.length) throw new Error('fixture commit failure')
    },
  })
  await call('source-save', { kind: 'inline', label: 'Fixture', content: content(alpha) })
  const [node] = (await call('sources')).nodes
  failGrant = true
  const failed = await action('share-save', { label: 'Failed', accountId: 'anne', nodeIds: [node.id] })
  assert(failed.status >= 500)
  assert.deepEqual((await call('sharing')).grants, [])
  const [link] = scope.list('proxy-subscription')
  const [connect] = scope.list('proxy-connect')
  assert.equal(link.id, connect.id)
  assert(link.revokedAt !== null && connect.revokedAt !== null)
  assert.deepEqual(scope.usage('proxy-subscription', link.id).events.map(event => event.operation), ['revoke', 'issue'])
  assert.deepEqual(scope.usage('proxy-connect', connect.id).events.map(event => event.operation), ['revoke', 'issue'])
  assert.equal(scope.reveal('proxy-subscription', link.id), null)
  assert.equal(runtime().authorize(connect.id, 'a'.repeat(43)), null)
})

test('assignment rechecks recipient eligibility and permits revocation without directory access', async t => {
  const { action, call, enabled } = await fixture(t)
  await call('source-save', { kind: 'inline', label: 'Fixture', content: content(alpha) })
  const [node] = (await call('sources')).nodes
  const input = { label: 'Fixture', accountId: 'anne', nodeIds: [node.id] }
  const grant = await call('share-save', input)
  enabled.delete('anne')
  assert.equal((await action('share-save', { ...input, id: grant.id })).status, 400)
  assert.equal((await action('subscription', grant, 'anne')).status, 401)
  assert.equal((await action('share-revoke', grant, 'manager')).status, 200)
  assert.deepEqual((await call('sharing')).grants, [])
})

test('a host without the recipient authorization bridge fails closed after plugin upgrade', async t => {
  const subscriptionOptions = {}
  const { action, call, restart } = await fixture(t, { subscriptionOptions })
  await call('source-save', { kind: 'inline', label: 'Fixture', content: content(alpha) })
  const [node] = (await call('sources')).nodes
  const input = { label: 'Fixture', accountId: 'anne', nodeIds: [node.id] }
  const grant = await call('share-save', input)
  subscriptionOptions.canAssign = undefined
  await restart()
  const sharing = await call('sharing')
  assert.equal(Object.hasOwn(sharing.grants[0], 'accountId'), false)
  assert.equal((await action('share-save', input)).status, 403)
  assert.equal((await action('share-revoke', grant)).status, 200)
})

test('scheduled source refresh preserves stale nodes on failure, prunes removed nodes, and rechecks permissions before commit', async t => {
  let now = 50_000
  let feed = content(alpha, beta)
  let fetches = 0
  let duringFetch
  const { action, call, enabled } = await fixture(t, { subscriptionOptions: {
    clock: () => now,
    refreshCheckMs: 20,
    fetcher: async () => {
      fetches++
      duringFetch?.()
      return feed
    },
  } })
  const source = await call('source-save', { label: 'Automatic', kind: 'url', url: 'https://fixture.net/sub?key=private', intervalMinutes: 5 })
  const [nodeA, nodeB] = (await call('sources')).nodes.map(node => node.id)
  const grant = await call('share-save', { label: 'Aggregate', accountId: 'anne', nodeIds: [nodeA, nodeB] })
  assert.equal(fetches, 1)
  feed = 'invalid'
  const failed = await action('source-refresh', source)
  assert.equal(failed.status, 400)
  const listing = await call('sources')
  assert.equal(listing.sources[0].error, 'source_invalid')
  assert.equal(listing.sources[0].nodeCount, 2)
  assert.doesNotMatch(JSON.stringify(listing), /fixture\.net|key=private/)

  feed = content(beta)
  now += 301_000
  for (let attempts = 0; attempts < 20; attempts++) {
    if ((await call('sources')).nodes.length === 1) break
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.deepEqual((await call('sharing')).grants[0], { ...grant, label: 'Aggregate', accountId: 'anne', nodeIds: [nodeB] })
  assert.equal((await call('sources')).sources[0].error, null)
  assert.equal(fetches, 3)
  feed = content(alpha)
  duringFetch = () => enabled.set('owner', ['device:read'])
  const rejected = await action('source-refresh', source)
  assert.equal(rejected.status, 403)
  enabled.set('owner', owner)
  duringFetch = undefined
  assert.deepEqual((await call('sources')).nodes.map(node => node.id), [nodeB])
  feed = 'proxies: []'
  await call('source-refresh', source)
  assert.deepEqual((await call('sources')).nodes, [])
  assert.deepEqual((await call('sharing')).grants[0].nodeIds, [])
  assert.equal((await action('subscription', grant, 'anne')).status, 403)
})

test('large cached subscription uploads in bounded authenticated chunks and survives a failed refresh', async t => {
  let requests = 0
  const { action, call, enabled } = await fixture(t, { subscriptionOptions: {
    clock: () => 1_000_000, refreshCheckMs: 20,
    fetcher: async () => { requests++; throw new Error('offline') },
  } })
  enabled.set('operator', owner)
  const proxies = Array.from({ length: 148 }, (_, index) => ({ ...alpha, name: 'Node ' + index }))
  const data = Buffer.from(JSON.stringify({ proxies, note: 'x'.repeat(700 * 1024) }))
  assert(data.length > 700 * 1024)
  const { upload } = await call('source-upload-start', {
    label: 'Cached', kind: 'url', url: 'https://fixture.net/sub?key=private', intervalMinutes: 5,
  })
  const chunk = data.subarray(0, 32 * 1024).toString('base64')
  assert.equal((await action('source-upload-part', { upload, part: 0, data: chunk }, 'anne')).status, 403)
  assert.equal((await action('source-upload-part', { upload, part: 0, data: chunk }, 'operator')).status, 404)
  assert.equal((await action('source-upload-part', { upload, part: 1, data: chunk })).status, 400)
  for (let offset = 0, part = 0; offset < data.length; offset += 32 * 1024, part++) {
    await call('source-upload-part', { upload, part, data: data.subarray(offset, offset + 32 * 1024).toString('base64') })
  }
  await call('source-upload-finish', { upload })
  for (let i = 0; i < 100 && !requests; i++) await delay(20)
  assert(requests > 0)
  const listing = await call('sources')
  assert.equal(listing.sources[0].kind, 'url')
  assert.equal(listing.sources[0].nodeCount, 148)
  assert.equal(listing.sources[0].error, 'source_unavailable')
  assert.doesNotMatch(JSON.stringify(listing), /key=private|fixture-origin-alpha/)
})

test('host file bootstrap is private, preview-only, and stays removed after restart', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'cordiss-proxy-private-fixture-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const path = join(folder, 'profile.yaml')
  await writeFile(path, content(alpha), { mode: 0o600 })
  const { call, action, restart } = await fixture(t, { subscriptionOptions: { bootstrapFiles: [{ path, label: 'Local preview' }] } })
  const listings = await call('sources')
  assert.deepEqual(listings.sources.map(source => source.kind), ['local'])
  assert.equal(listings.nodes[0].assignable, false)
  assert.doesNotMatch(JSON.stringify(listings), /profile\.yaml|fixture-origin|first\.fixture/)
  assert.equal((await action('share-save', { label: 'Preview', accountId: 'anne', nodeIds: [listings.nodes[0].id] })).status, 400)
  await call('source-remove', { id: listings.sources[0].id })
  await restart()
  assert.deepEqual((await call('sources')).sources, [])
})

const binary = process.env.CORDISS_TEST_PROXY_ENGINE

test('issued subscription forwards real traffic across two Mihomo routes and revocation closes its live tunnel', {
  skip: !binary, timeout: 30_000,
}, async t => {
  async function listen(server) {
    const sockets = new Set()
    server.on('connection', socket => {
      sockets.add(socket)
      socket.on('error', () => socket.destroy())
      socket.once('close', () => sockets.delete(socket))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(async () => {
      for (const socket of sockets) socket.destroy()
      if (server.listening) await new Promise(resolve => server.close(resolve))
    })
    return server.address().port
  }
  const targetPort = await listen(createServer((req, res) => {
    assert.equal(req.headers['proxy-authorization'], undefined)
    res.end('isolated destination ' + req.url)
  }))
  const target = '127.0.0.1:' + targetPort
  const visited = []
  const upstreamUser = 'upstream-fixture-user'
  const upstreamPassword = 'upstream-fixture-password'
  const credentials = (username, password) => 'Basic ' + Buffer.from(username + ':' + password).toString('base64')

  async function egress(name) {
    const server = createServer()
    server.on('connect', (req, client, head) => {
      assert.equal(req.url, target)
      assert.equal(req.headers['proxy-authorization'], credentials(upstreamUser, upstreamPassword))
      visited.push(name)
      const socket = connect(targetPort, '127.0.0.1')
      socket.on('error', () => client.destroy())
      client.once('close', () => socket.destroy())
      socket.once('connect', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length) socket.write(head)
        socket.pipe(client).pipe(socket)
      })
    })
    return {
      name, type: 'http', server: '127.0.0.1', port: await listen(server), username: upstreamUser, password: upstreamPassword,
    }
  }
  const one = await egress('private fixture A')
  const two = await egress('private fixture B')
  const reservation = createTcpServer()
  const gatewayPort = await listen(reservation)
  await new Promise(resolve => reservation.close(resolve))
  const gateway = createProxyGateway({ endpoint: 'http://127.0.0.1:' + gatewayPort, binary, allowPrivateHosts: true })
  const { call } = await fixture(t, { gateway, subscriptionOptions: { allowPrivateNodes: true } })
  for (const [index, node] of [one, two].entries()) {
    await call('source-save', { label: 'Inventory ' + index, kind: 'inline', content: content(node) })
  }
  const nodeIds = (await call('sources')).nodes.map(node => node.id)
  const grant = await call('share-save', { label: 'Pool', accountId: 'anne', nodeIds })
  for (let attempts = 0; attempts < 160 && !gateway.ready(nodeIds); attempts++) await delay(50)
  assert(gateway.ready(nodeIds))

  const { url } = await call('subscription', grant, 'anne')
  const [{ server, port, username, password }, , pin] = (await (await fetch(url)).json()).proxies
  const clientOptions = (username, password, additional) => ({
    hostname: server, port, agent: false, signal: AbortSignal.timeout(8_000),
    headers: { 'Proxy-Authorization': credentials(username, password) }, ...additional,
  })
  function fetchVia(user, credential) {
    return new Promise((resolve, reject) => {
      const outbound = request(clientOptions(user, credential, { path: 'http://' + target + '/request' }), async response => {
        try {
          const chunks = []
          for await (const chunk of response) chunks.push(chunk)
          resolve([response.statusCode, Buffer.concat(chunks).toString()])
        } catch (error) { reject(error) }
      })
      outbound.once('error', reject)
      outbound.end()
    })
  }
  for (let index = 0; index < 4; index++) {
    assert.deepEqual(await fetchVia(username, password), [200, 'isolated destination /request'])
  }
  assert.deepEqual(visited, [one.name, two.name, one.name, two.name])
  assert.deepEqual(await fetchVia(pin.username, pin.password), [200, 'isolated destination /request'])
  assert.equal(visited.at(-1), two.name)

  const opening = request(clientOptions(username, password, { method: 'CONNECT', path: target }))
  opening.end()
  const [opened, socket] = await once(opening, 'connect')
  assert.equal(opened.statusCode, 200)
  socket.on('error', () => {})
  const closed = once(socket, 'close', { signal: AbortSignal.timeout(5000) })
  await call('share-revoke', grant)
  await closed
  assert.equal((await fetch(url)).status, 404)
  assert.equal((await fetchVia(username, password))[0], 407)
})
