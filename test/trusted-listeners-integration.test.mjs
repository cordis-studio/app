import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { connect } from 'node:net'
import { lstat, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import test from 'node:test'
import { createHost, httpResponse } from '../src/host.js'
import { startApplication } from '../src/application.js'
import { openIdentityStore } from '../plugins/identity/src/store.js'
const candidate = await import('../plugins/identity/src/origins.js').catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND' && error.url?.endsWith('/plugins/identity/src/origins.js')) return null
  throw error
})
const { originCookieName } = candidate ?? {}
const dualOriginTest = (name, fn) => test(name, { skip: candidate ? false : 'Dual-socket listener candidate is not part of this release' }, fn)

// Run only in a private Linux test container whose two directories were
// pre-created as uid 1000, mode 02710, and separate groups 101/102.
const root = '/fixtures'
const listeners = [
  { socketPath: root + '/http/app.sock', protocol: 'http', gid: 101,
    origins: ['http://192.0.2.5:3000', 'http://nas.local:3000'] },
  { socketPath: root + '/https/app.sock', protocol: 'https', gid: 102,
    origins: ['https://192.0.2.5:8443', 'https://nas.local:8443'] },
]
const allOrigins = listeners.flatMap(row => row.origins)
const empty = { type: 'object', additionalProperties: false }
const action = { exposeToAi: true, permission: 'test:use', title: 'Test', description: 'Test',
  inputSchema: empty, outputSchema: empty, readOnly: true }
function call(path, origin, options = {}) {
  const index = origin.startsWith('https:') ? 1 : 0
  return new Promise((resolve, reject) => {
    const headers = options.rawHeaders ?? { Host: new URL(origin).host, 'X-Cordiss-Client-IP': '192.0.2.100', ...(options.originHeader && { Origin: options.originHeader }),
      ...(options.headers ?? {}) }
    const req = httpRequest({ socketPath: options.socketPath ?? listeners[index].socketPath, path, method: options.method ?? 'GET', headers }, res => {
      const chunks = []; res.on('data', value => chunks.push(value)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers,
        body: Buffer.concat(chunks).toString() }))
    })
    req.on('error', reject); req.end(options.body)
  })
}
async function rejectsWithoutSocket(path) {
  await assert.rejects(new Promise((resolve, reject) => { const c = connect(path); c.once('connect', resolve); c.once('error', reject) }))
}

dualOriginTest('real Host binds four origins to socket protocol and checks routes before JSON or credentials', async t => {
  const host = await createHost({ trustedListeners: listeners })
  t.after(() => host.close())
  host.installActionRoutes()
  let handlerCalls = 0, subscriptionCalls = 0, authenticates = 0, captured
  await host.context.use(ctx => {
    ctx.provide('platformAuthenticate', ({request}) => { authenticates++; return { id:'u', kind:'user', credential:{kind:request.headers.cookie ? 'session' : 'api-key'}, permissions:['test:use'] } })
    ctx.provide('platformAuthorize', () => true)
  })
  await host.mountPlugin('test', { inject:['platformActions','platformRoutes'], apply(ctx) {
    ctx.platformActions.register('secure', { ...action, requireHttps:true }, call => { handlerCalls++; captured = call; return {} })
    ctx.platformRoutes.register('probe', { public:true }, (request, context) => ({ origin:context.trustedOrigin, transport:context.trustedTransport,
      remoteAddress:request.remoteAddress, internalHeader:request.headers['x-cordiss-client-ip'] ?? null, resolved:host.resolveRequestOrigin(request), readonly: !Object.getOwnPropertyDescriptor(context,'trustedOrigin').writable }))
    ctx.platformRoutes.register('secret', { public:true, bearer:true, requireHttps:true }, () => { handlerCalls++; return {} })
    ctx.platformRoutes.register('mutation', { permission:'test:use', method:'POST', body:'json' }, () => ({}))
    ctx.platformRoutes.register('optional', { public:true, authenticate:'optional', method:'POST', body:'json' }, () => ({}))
  } })
  await host.mountPlugin('proxy-services', { inject:['platformRoutes'], apply(ctx) {
    ctx.platformRoutes.register('subscription/:token', { public:true }, () => { subscriptionCalls++; return {} })
  } })
  await host.mountPlugin('identity', { inject:['platformRoutes'], apply(ctx) {
    ctx.platformRoutes.register('sso/callback', { public:true }, request => ({ cookies:request.headers.cookie }))
  } })
  await host.listenSockets()
  for (const [index, origin] of allOrigins.entries()) {
    const response = await call('/v1/plugins/test/probe', origin)
    assert.equal(response.status, 200)
    assert.deepEqual(JSON.parse(response.body), { origin, transport:index < 2 ? 'http' : 'https', remoteAddress:'192.0.2.100', internalHeader:null, resolved:origin, readonly:true })
    assert.equal((await call('/v1/status', origin)).status, 200)
    assert.equal((await call('/v1/status', origin, { originHeader:allOrigins[(index + 1) % 4] })).status, 403)
  }
  assert.equal((await call('/v1/status', allOrigins[0], { headers:{Host:'attacker.example'} })).status, 421)
  assert.equal((await call('/v1/status', allOrigins[0], { headers:{'X-Forwarded-Proto':'https'} })).status, 200)
  assert.equal((await call('/v1/status', allOrigins[0], { headers:{Forwarded:'proto=https'} })).status, 200)
  assert.equal((await call('/v1/status', allOrigins[0], {headers:{'X-Cordiss-Client-IP':'invalid'}})).status, 421)
  assert.equal((await call('/v1/status', allOrigins[0], {rawHeaders:['Host',new URL(allOrigins[0]).host,'X-Cordiss-Client-IP','192.0.2.100','X-Cordiss-Client-IP','192.0.2.101']})).status, 421)
  assert.equal((await call('/v1/status', allOrigins[0], {rawHeaders:['Host',new URL(allOrigins[0]).host]})).status, 421)
  const spoofed = await call('/v1/plugins/test/probe', allOrigins[0], {headers:{'X-Forwarded-Proto':'https','X-Forwarded-Host':new URL(allOrigins[3]).host}})
  assert.equal(JSON.parse(spoofed.body).origin, allOrigins[0]); assert.equal(JSON.parse(spoofed.body).transport, 'http')
  assert.equal((await call('http://nas.local:3000/v1/status', allOrigins[1])).status, 421)
  assert.equal((await call('/v1/status', allOrigins[0], {rawHeaders:['Host',new URL(allOrigins[0]).host,'Host',new URL(allOrigins[0]).host,'X-Cordiss-Client-IP','192.0.2.100']})).status, 421)
  assert.equal((await call('/v1/status', allOrigins[0], {rawHeaders:['Host',new URL(allOrigins[0]).host,'Origin',allOrigins[0],'Origin',allOrigins[0],'X-Cordiss-Client-IP','192.0.2.100']})).status, 403)
  const post = {method:'POST',headers:{Authorization:'Bearer fixture','Content-Type':'application/json'},body:'not-json'}
  assert.equal((await call('/v1/actions/test.secure', allOrigins[0], post)).status, 404)
  assert.equal(authenticates, 0)
  assert.equal((await call('/v1/plugins/test/secret', allOrigins[0], {headers:{Authorization:'Bearer fixture'}})).status, 404)
  assert.equal((await call('/v1/plugins/proxy-services/subscription/a-token', allOrigins[0], {headers:{'X-Forwarded-Proto':'https',Forwarded:'proto=https'}})).status, 404)
  assert.equal(subscriptionCalls, 0); assert.equal(handlerCalls, 0)
  assert.equal((await call('/v1/plugins/proxy-services/subscription/a-token', allOrigins[3])).status, 200)
  for (const path of ['/v1/plugins/test/mutation','/v1/plugins/test/optional']) {
    const session = {method:'POST',headers:{Cookie:'session=fixture','Content-Type':'application/json'},body:'{}'}
    assert.equal((await call(path, allOrigins[0], session)).status, 403)
    assert.equal((await call(path, allOrigins[0], {...session,originHeader:allOrigins[1]})).status, 403)
    assert.equal((await call(path, allOrigins[0], {...session,originHeader:allOrigins[0]})).status, 200)
    assert.equal((await call(path, allOrigins[0], {method:'POST',headers:{Authorization:'Bearer fixture','Content-Type':'application/json'},body:'{}'})).status, 200)
  }
  const result = await call('/v1/actions/test.secure', allOrigins[3], {...post, body:'{"input":{}}'})
  assert.equal(result.status, 200); assert.equal(captured.trustedOrigin, allOrigins[3]); assert.equal(captured.trustedTransport, 'https')
  assert.equal(await captured.reauthorize(), true)
  const cookie = 'a=ignore; cordiss-oidc-ABCDEFGHIJKLMNOPQRSTUV=a; __Host-cordiss-oidc-abcdefghijklmnopqrstuv=b; cordiss-oidc=old; session=private'
  const cb = await call('/v1/plugins/identity/sso/callback', allOrigins[3], {headers:{Cookie:cookie}})
  assert.equal(JSON.parse(cb.body).cookies, 'cordiss-oidc-ABCDEFGHIJKLMNOPQRSTUV=a; __Host-cordiss-oidc-abcdefghijklmnopqrstuv=b')
  host.beginDrain()
  assert.equal((await call('/v1/status', allOrigins[0])).status, 503)
  assert.equal((await call('/v1/status', allOrigins[3])).status, 503)
})

dualOriginTest('real application signs in separately on four listeners and rejects renamed cross-origin sessions', async t => {
  const dataDirectory = root + '/data'
  await mkdir(dataDirectory, {recursive:true})
  const databasePath = dataDirectory + '/identity/identity.sqlite'
  const store = openIdentityStore({ databasePath })
  try { await store.bootstrapAdministrator({username:'admin', password:'Synthetic password 123!', permissions:['actions:discover']}) } finally { store.close() }
  const app = await startApplication({ dataDirectory, trustedListeners:listeners, passkeyOrigins:[allOrigins[3]], oidcOrigins:[], pluginStore:[] })
  t.after(() => app.close())
  const cookies = []
  for (const origin of allOrigins) {
    const result = await call('/v1/plugins/identity/login', origin, {method:'POST',originHeader:origin,
      headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'admin',password:'Synthetic password 123!'})})
    assert.equal(result.status,200,`${origin} ${result.body}`)
    cookies.push(result.headers['set-cookie'][0].split(';',1)[0])
  }
  for (let i=0; i<allOrigins.length; i++) {
    const origin = allOrigins[i]
    const me = await call('/v1/plugins/identity/me',origin,{headers:{Cookie:cookies[i]}})
    assert.equal(JSON.parse(me.body).principal.kind,'user')
    const stolen = cookies[(i + 1) % cookies.length].split('=')[1]
    const renamed = `${originCookieName(origin,'session')}=${stolen}`
    const replay = await call('/v1/plugins/identity/me',origin,{headers:{Cookie:renamed}})
    assert.equal(JSON.parse(replay.body).principal,null)
  }
})

dualOriginTest('socket lifecycle rejects active listeners and unexpected files or symlinks; reclaims a stale owned socket', async t => {
  const path = listeners[0].socketPath
  const existing = createServer()
  existing.listen(path); await once(existing,'listening')
  const host = await createHost({trustedListeners:listeners})
  await assert.rejects(host.listenSockets(), /already in use or unsafe/)
  await host.close(); await new Promise(resolve => existing.close(resolve))
  await writeFile(path,'do not remove')
  const fileHost = await createHost({trustedListeners:listeners})
  await assert.rejects(fileHost.listenSockets(), /already in use or unsafe/)
  assert.equal((await lstat(path)).isFile(),true)
  await fileHost.close(); await rm(path)
  await symlink('/does-not-exist',path)
  const linkHost = await createHost({trustedListeners:listeners})
  await assert.rejects(linkHost.listenSockets(), /already in use or unsafe/)
  assert.equal((await lstat(path)).isSymbolicLink(),true)
  await linkHost.close(); await rm(path)
  const child = spawn(process.execPath, ['-e', `process.umask(0o077); require('node:http').createServer().listen(${JSON.stringify(path)},()=>console.log('ready'))`], {stdio:['ignore','pipe','ignore']})
  await once(child.stdout,'data'); child.kill('SIGKILL'); await once(child,'exit')
  const stale = await createHost({trustedListeners:listeners})
  await stale.listenSockets()
  assert.equal((await call('/v1/status',allOrigins[0])).status,200)
  await stale.close()
  await rejectsWithoutSocket(path)
})
