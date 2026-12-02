import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { request as httpRequest } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import { createHost } from '../src/host.js'
import { readConfiguration } from '../src/configuration.js'

const candidate = await import('../src/trusted-listeners.js').catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND' && error.url?.endsWith('/src/trusted-listeners.js')) return null
  throw error
})
const { normalizeOriginSettings } = candidate ?? {}
const dualOriginTest = (name, fn) => test(name, { skip: candidate ? false : 'Dual-socket listener candidate is not part of this release' }, fn)

const pair = origin => [
  { socketPath:'/run/test/http/app.sock', protocol:'http', gid:101, origins:['http://device.local:3000', ...(origin.startsWith('http:') ? [origin] : [])] },
  { socketPath:'/run/test/https/app.sock', protocol:'https', gid:102, origins:['https://device.local:8443', ...(origin.startsWith('https:') && origin !== 'https://device.local:8443' ? [origin] : [])] },
]

dualOriginTest('passkey origins require an explicitly configured valid HTTPS RP name', () => {
  for (const origin of ['https://device.local:8443','https://device.example.com:8443','https://localhost:8443']) {
    assert.deepEqual(normalizeOriginSettings({trustedListeners:pair(origin),passkeyOrigins:[origin]}).passkeyOrigins,[origin])
  }
  for (const origin of ['https://192.0.2.1:8443','https://com:8443','http://device.local:8443']) {
    assert.throws(() => normalizeOriginSettings({trustedListeners:pair(origin),passkeyOrigins:[origin]}),/Passkey/)
  }
  assert.throws(() => normalizeOriginSettings({trustedListeners:pair('https://other.example.com:8443'),passkeyOrigins:['https://missing.example.com:8443']}),/origin list/)
})

dualOriginTest('socket gateway groups must be separate and non-root', () => {
  const same = pair('https://device.local:8443').map(listener => ({...listener, gid:101}))
  assert.throws(() => normalizeOriginSettings({trustedListeners:same}),/separate directories and gateway groups/)
  const root = pair('https://device.local:8443').map((listener,index) => index ? {...listener,gid:0} : listener)
  assert.throws(() => normalizeOriginSettings({trustedListeners:root}),/Invalid trusted socket listener/)
})

test('the current configuration rejects unsupported dual-listener settings', async t => {
  if (candidate) return t.skip('Dual-socket listener support is available')
  const directory=await mkdtemp(join(tmpdir(),'cordiss-no-dual-origin-'))
  t.after(()=>rm(directory,{recursive:true,force:true}))
  const config=join(directory,'server.json')
  await writeFile(config,JSON.stringify({dataDirectory:directory,trustedListeners:pair('https://device.local:8443')}))
  await assert.rejects(readConfiguration({CORDISS_SERVER_CONFIG:config}),/Invalid CordisS configuration/)
})

test('HTTPS-only routes require the exact host and the trusted proxy proof before running', async t => {
  const proof=randomBytes(32).toString('base64url'), origin='https://device.example:8443'
  const host=await createHost({browserOrigin:origin,trustedProxyToken:proof})
  t.after(()=>host.close())
  let calls=0
  await host.mountPlugin('probe',{inject:['platformRoutes'],apply(ctx){
    ctx.platformRoutes.register('secure',{public:true,requireHttps:true},(request,context)=>{
      calls++;return {origin:context.trustedOrigin,transport:context.trustedTransport,
        leaked:request.headers['x-cordiss-proxy-proof']??null}
    })
  }})
  const address=await host.listen(0,'127.0.0.1')
  const call=headers=>new Promise((resolve,reject)=>{
    const req=httpRequest({host:'127.0.0.1',port:address.port,path:'/v1/plugins/probe/secure',headers},response=>{
      const chunks=[];response.on('data',chunk=>chunks.push(chunk));response.on('end',()=>resolve({status:response.statusCode,body:JSON.parse(Buffer.concat(chunks))}))
    });req.on('error',reject);req.end()
  })
  for(const headers of [
    {Host:'device.example:8443','X-Forwarded-Proto':'https'},
    {Host:'device.example:8443','X-Cordiss-Proxy-Proof':'wrong'},
    {Host:'other.example:8443','X-Cordiss-Proxy-Proof':proof},
    ['Host','device.example:8443','X-Cordiss-Proxy-Proof',proof,'X-Cordiss-Proxy-Proof',proof],
  ])assert.equal((await call(headers)).status,404)
  const accepted=await call({Host:'device.example:8443','X-Cordiss-Proxy-Proof':proof})
  assert.equal(accepted.status,200)
  assert.deepEqual(accepted.body,{origin,transport:'https',leaked:null})
  assert.equal(calls,1)
})

test('secure actions reject untrusted requests before authentication or JSON parsing', async t => {
  const host=await createHost({allowLoopbackSecureContext:true})
  t.after(()=>host.close())
  const address=await host.listen(0,'127.0.0.1'),origin=`http://127.0.0.1:${address.port}`
  host.installActionRoutes({browserOrigin:origin})
  let authentications=0
  await host.context.use(ctx=>{
    ctx.provide('platformAuthenticate',()=>{authentications++;return {id:'fixture',kind:'user',credential:{kind:'session'},permissions:['probe:write']}})
    ctx.provide('platformAuthorize',()=>true)
  })
  await host.mountPlugin('probe',{inject:['platformActions'],apply(ctx){
    ctx.platformActions.register('secure',{title:'Fixture',description:'Fixture secure action',permission:'probe:write',
      exposeToAi:false,readOnly:false,requireHttps:true,allowLoopbackHttp:true,
      inputSchema:{type:'object',additionalProperties:false},outputSchema:{type:'object',additionalProperties:false}},()=>({}))
  }})
  const send=(hostHeader,body)=>new Promise((resolve,reject)=>{
    const request=httpRequest({host:'127.0.0.1',port:address.port,path:'/v1/actions/probe.secure',method:'POST',
      headers:{Host:hostHeader,Origin:origin,'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)}},response=>{
      response.resume();response.on('end',()=>resolve(response.statusCode))
    });request.on('error',reject);request.end(body)
  })
  assert.equal(await send(`forged.example:${address.port}`,'{broken'),404)
  assert.equal(authentications,0)
  assert.equal(await send(`127.0.0.1:${address.port}`,'{"input":{}}'),200)
  assert.ok(authentications>0)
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
  assert.deepEqual(response.body, {origin:null,transport:null,remoteAddress:'127.0.0.1',leaked:null})
  const denied = await request('/v1/plugins/probe/protected')
  assert.equal(denied.status,404)
  const invalid = await createHost({browserOrigin:origin,allowLoopbackSecureContext:true})
  assert.throws(() => invalid.listen(port,'0.0.0.0'), /requires a loopback listener/)
  await invalid.close()
  const spoofedTls = await createHost({browserOrigin:'https://device.example.com'})
  await spoofedTls.mountPlugin('probe', { inject:['platformRoutes'], apply(ctx) {
    ctx.platformRoutes.register('status',{public:true},(_request,context) => ({origin:context.trustedOrigin,transport:context.trustedTransport}))
  } })
  const wide = await spoofedTls.listen(0,'0.0.0.0')
  const spoofed = await new Promise((resolve,reject) => {
    const req = httpRequest({host:'127.0.0.1',port:wide.port,path:'/v1/plugins/probe/status',
      headers:{Host:'device.example.com','X-Forwarded-Proto':'https'}}, response => {
      const chunks=[];response.on('data',chunk=>chunks.push(chunk));response.on('end',()=>resolve(JSON.parse(Buffer.concat(chunks))))
    });req.on('error',reject);req.end()
  })
  assert.deepEqual(spoofed,{origin:null,transport:null})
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

test('the localhost development origin accepts its same-port numeric OAuth callback', async t => {
  const port=await freePort(), origin=`http://localhost:${port}`, numeric=`http://127.0.0.1:${port}`
  const host=await createHost({browserOrigin:origin,allowLoopbackSecureContext:true})
  t.after(()=>host.close())
  await host.mountPlugin('probe',{inject:['platformRoutes'],apply(ctx){
    ctx.platformRoutes.register('callback',{public:true,requireHttps:true,allowLoopbackHttp:true},(_request,context)=>({
      origin:context.trustedOrigin,transport:context.trustedTransport,
    }))
  }})
  await host.listen(port,'127.0.0.1')
  const result=await (await fetch(numeric+'/v1/plugins/probe/callback')).json()
  assert.deepEqual(result,{origin:numeric,transport:'loopback-development'})
})

dualOriginTest('explicit loopback aliases share a loopback listener but retain separate origins', async t => {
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
