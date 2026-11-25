import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { request as httpRequest } from 'node:http'
import test from 'node:test'
import { createHost } from '../src/host.js'
import { normalizeOriginSettings } from '../src/trusted-listeners.js'

const pair = origin => [
  { socketPath:'/run/test/http/app.sock', protocol:'http', gid:101, origins:['http://device.local:3000', ...(origin.startsWith('http:') ? [origin] : [])] },
  { socketPath:'/run/test/https/app.sock', protocol:'https', gid:102, origins:['https://device.local:8443', ...(origin.startsWith('https:') && origin !== 'https://device.local:8443' ? [origin] : [])] },
]

test('passkey origins require an explicitly configured valid HTTPS RP name', () => {
  for (const origin of ['https://device.local:8443','https://device.example.com:8443','https://localhost:8443']) {
    assert.deepEqual(normalizeOriginSettings({trustedListeners:pair(origin),passkeyOrigins:[origin]}).passkeyOrigins,[origin])
  }
  for (const origin of ['https://192.0.2.1:8443','https://com:8443','http://device.local:8443']) {
    assert.throws(() => normalizeOriginSettings({trustedListeners:pair(origin),passkeyOrigins:[origin]}),/Passkey/)
  }
  assert.throws(() => normalizeOriginSettings({trustedListeners:pair('https://other.example.com:8443'),passkeyOrigins:['https://missing.example.com:8443']}),/origin list/)
})

test('socket gateway groups must be separate and non-root', () => {
  const same = pair('https://device.local:8443').map(listener => ({...listener, gid:101}))
  assert.throws(() => normalizeOriginSettings({trustedListeners:same}),/separate directories and gateway groups/)
  const root = pair('https://device.local:8443').map((listener,index) => index ? {...listener,gid:0} : listener)
  assert.throws(() => normalizeOriginSettings({trustedListeners:root}),/Invalid trusted socket listener/)
})

async function freePort() {
  const server = createServer(); await new Promise(resolve => server.listen(0,'127.0.0.1',resolve))
  const port = server.address().port; await new Promise(resolve => server.close(resolve)); return port
}

test('explicit wide HTTP binding never gains HTTPS or loopback trust from request headers', async t => {
  const port = await freePort(), origin = `http://localhost:${port}`
  const host = await createHost({browserOrigin:origin})
  t.after(() => host.close())
  await host.mountPlugin('probe', { inject:['platformRoutes'], apply(ctx) {
    ctx.platformRoutes.register('status',{public:true},(request,context) => ({origin:context.trustedOrigin,transport:context.trustedTransport,
      remoteAddress:request.remoteAddress, leaked:request.headers['x-cordiss-client-ip'] ?? null}))
    ctx.platformRoutes.register('protected',{public:true,requireHttps:true,allowLoopbackHttp:true},() => ({}))
  } })
  await host.listen(port,'0.0.0.0')
  const request = path => new Promise((resolve, reject) => {
    const req = httpRequest({host:'127.0.0.1',port,path,headers:{Host:`localhost:${port}`,
      'X-Cordiss-Client-IP':'192.0.2.99','X-Forwarded-Proto':'https'}}, response => {
      const chunks=[]; response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({status:response.statusCode,body:JSON.parse(Buffer.concat(chunks))}))
    }); req.on('error',reject); req.end()
  })
  const response = await request('/v1/plugins/probe/status')
  assert.deepEqual(response.body, {origin,transport:'http',remoteAddress:'127.0.0.1',leaked:null})
  const denied = await request('/v1/plugins/probe/protected')
  assert.equal(denied.status,404)
  const invalid = await createHost({browserOrigin:origin,allowLoopbackSecureContext:true})
  assert.throws(() => invalid.listen(port,'0.0.0.0'), /requires a loopback listener/)
  await invalid.close()
  const spoofedTls = await createHost({browserOrigin:'https://device.example.com'})
  assert.throws(() => spoofedTls.listen(port,'0.0.0.0'), /Invalid HTTP listener origin/)
  await spoofedTls.close()
})

test('loopback secure development exception requires both host and route opt-in', async t => {
  const port = await freePort(), origin = `http://127.0.0.1:${port}`
  const host = await createHost({browserOrigin:origin,allowLoopbackSecureContext:true})
  t.after(() => host.close())
  await host.mountPlugin('probe', { inject:['platformRoutes'], apply(ctx) {
    ctx.platformRoutes.register('strict',{public:true,requireHttps:true},() => ({}))
    ctx.platformRoutes.register('allowed',{public:true,requireHttps:true,allowLoopbackHttp:true},(_request, {trustedTransport}) => ({trustedTransport}))
  } })
  await host.listen(port,'127.0.0.1')
  assert.equal((await fetch(origin + '/v1/plugins/probe/strict')).status,404)
  assert.deepEqual(await (await fetch(origin + '/v1/plugins/probe/allowed')).json(),{trustedTransport:'loopback-development'})
})

test('explicit loopback aliases share a loopback listener but retain separate origins', async t => {
  const port = await freePort(), local = `http://localhost:${port}`, numeric = `http://127.0.0.1:${port}`
  const options = {browserOrigin:local,allowLoopbackSecureContext:true,loopbackOrigins:[local,numeric]}
  const host = await createHost(options)
  t.after(() => host.close())
  await host.mountPlugin('probe', {inject:['platformRoutes'],apply(ctx) {
    ctx.platformRoutes.register('status',{public:true},(_request,{trustedOrigin,trustedTransport}) => ({trustedOrigin,trustedTransport}))
  }})
  await host.listen(port,'127.0.0.1')
  for (const origin of [local,numeric]) {
    const result = await new Promise((resolve,reject) => {
      const req = httpRequest({host:'127.0.0.1',port,path:'/v1/plugins/probe/status',headers:{Host:new URL(origin).host}}, response => {
        const chunks=[]; response.on('data',chunk => chunks.push(chunk)); response.on('end', () => resolve(JSON.parse(Buffer.concat(chunks))))
      }); req.on('error',reject); req.end()
    })
    assert.deepEqual(result,{trustedOrigin:origin,trustedTransport:'loopback-development'})
  }
  assert.deepEqual(normalizeOriginSettings({origin:local,allowLoopbackSecureContext:true,loopbackOrigins:[local,numeric]}).origins,[local,numeric])
  assert.throws(() => normalizeOriginSettings({origin:local,loopbackOrigins:[local,numeric]}),/explicit loopback/)
  assert.throws(() => normalizeOriginSettings({allowLoopbackSecureContext:true,loopbackOrigins:[local,`http://127.0.0.1:${port+1}`]}),/Invalid loopback/)
  assert.throws(() => normalizeOriginSettings({allowLoopbackSecureContext:true,loopbackOrigins:[local,'http://device.local:3000']}),/Invalid loopback/)
  assert.throws(() => normalizeOriginSettings({allowLoopbackSecureContext:true,loopbackOrigins:[local,numeric],trustedListeners:pair('https://device.local:8443')}),/cannot be used with sockets/)
})
