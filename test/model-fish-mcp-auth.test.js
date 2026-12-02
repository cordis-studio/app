import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import test from 'node:test'
import {createFishMcpAuth} from '../plugins/model-services/fish-mcp-auth.js'
const receiveAtNas=(auth,url)=>auth.receive(url,'https://nas.example','https')

const fail=(status,code)=>{throw Object.assign(new Error(code),{status,code})}
const trustedNas={trustedOrigin:'https://nas.example',trustedTransport:'https'}
const memory=()=>{let value={upstreams:[]};return {read:()=>structuredClone(value),update:fn=>{const next=structuredClone(value),result=fn(next);value=next;return result}}}
const rejection=(status,code)=>error=>error.status===status&&error.code===code

test('Fish MCP OAuth binds PKCE, owner and callback; tokens never appear in responses',async()=>{
 const store=memory(),requests=[];let clock=1_000_000
 const fetcher=async(url,options)=>{requests.push({url,body:options.body,redirect:options.redirect})
  if(url.endsWith('/oauth/register'))return Response.json({client_id:'fixture-client'})
  if(url.endsWith('/oauth/token'))return Response.json({access_token:'fixture-access',refresh_token:'fixture-refresh',token_type:'Bearer',expires_in:3600,scope:'mcp'})
  throw Error('unexpected endpoint')}
 const auth=createFishMcpAuth({...store,fetcher,fail,now:()=>clock})
 await assert.rejects(auth.start({origin:'http://192.0.2.2:3000',mode:'automatic',principalId:'admin',reauthorize:async()=>true}),rejection(400,'invalid_origin'))
 assert.equal(requests.length,0)
 const started=await auth.start({origin:'https://nas.example',trustedTransport:'https',mode:'automatic',principalId:'admin',reauthorize:async()=>true})
 const url=new URL(started.authorizationUrl),state=url.searchParams.get('state'),challenge=url.searchParams.get('code_challenge')
 assert.equal(url.origin,'https://fish.audio');assert.equal(url.searchParams.get('resource'),'https://api.fish.audio/mcp')
 assert.equal(started.redirectUri,'https://nas.example/v1/plugins/model-services/gateway/fish-mcp/callback')
 const stored=store.read().fishMcpAuth.flows[0]
 assert.equal(JSON.stringify(stored).includes(state),false);assert.equal(JSON.stringify(stored).includes(started.flowId),false)
 assert.equal(challenge,createHash('sha256').update(stored.verifier).digest('base64url'))
 assert.deepEqual(await auth.finish({flowId:started.flowId,principalId:'admin',reauthorize:async()=>true,...trustedNas}),{status:'waiting'})
 await assert.rejects(auth.finish({flowId:started.flowId,principalId:'other',reauthorize:async()=>true,...trustedNas}),rejection(404,'not_found'))
 assert.throws(()=>receiveAtNas(auth,'/v1/plugins/model-services/gateway/fish-mcp/callback?state=bad&code=fixture'),rejection(400,'invalid_callback'))
 receiveAtNas(auth,'/v1/plugins/model-services/gateway/fish-mcp/callback?state='+encodeURIComponent(state)+'&code=fixture-code')
 assert.throws(()=>receiveAtNas(auth,'/v1/plugins/model-services/gateway/fish-mcp/callback?state='+encodeURIComponent(state)+'&code=fixture-code'),rejection(400,'invalid_callback'))
 const result=await auth.finish({flowId:started.flowId,principalId:'admin',reauthorize:async()=>true,...trustedNas})
 assert.equal(result.status,'connected');assert.equal(result.refreshable,true);assert(!JSON.stringify(result).includes('fixture-access'))
 const root=store.read(),source=root.upstreams[0],connection=root.fishMcpAuth.connections[0]
 assert.equal(source.provider,'fish-mcp');assert.deepEqual(source.models,['fish-mcp-tts']);assert.equal(source.credential,null)
 assert.equal(connection.accessToken,'fixture-access');assert.equal(connection.refreshToken,'fixture-refresh')
 assert(requests.every(item=>item.redirect==='error'))
 assert.equal(await auth.token(connection.id),'fixture-access')
 clock+=3_600_000
 const [first,second]=await Promise.all([auth.token(connection.id),auth.token(connection.id)])
 assert.equal(first,'fixture-access');assert.equal(second,'fixture-access')
 assert.equal(requests.filter(item=>item.url.endsWith('/oauth/token')).length,2,'concurrent refresh is coalesced')
 await assert.rejects(auth.start({origin:'https://nas.example',trustedTransport:'https',mode:'automatic',principalId:'admin',reauthorize:async()=>true}),rejection(409,'already_connected'))
})

test('manual loopback callback works remotely and uncertain refresh is not retried',async()=>{
 const store=memory();let clock=1_000_000,tokenCalls=0
 const fetcher=async(url)=>{
  if(url.endsWith('/oauth/register'))return Response.json({client_id:'fixture-client'})
  tokenCalls++
  if(tokenCalls===1)return Response.json({access_token:'one',refresh_token:'refresh',token_type:'Bearer',expires_in:60})
  throw Error('ambiguous network failure')
 }
 const auth=createFishMcpAuth({...store,fetcher,fail,now:()=>clock})
 const started=await auth.start({origin:'http://nas.local:3000',mode:'manual',principalId:'admin',reauthorize:async()=>true})
 assert.equal(started.redirectUri,'http://127.0.0.1:14573/fish-mcp/callback')
 const state=new URL(started.authorizationUrl).searchParams.get('state')
 await assert.rejects(auth.finish({flowId:started.flowId,callbackUrl:'http://attacker.invalid/callback?state='+state+'&code=fixture',principalId:'admin',reauthorize:async()=>true}),rejection(400,'invalid_callback'))
 const result=await auth.finish({flowId:started.flowId,callbackUrl:started.redirectUri+'?state='+state+'&code=fixture',principalId:'admin',reauthorize:async()=>true})
 const connection=store.read().fishMcpAuth.connections[0];assert.equal(result.status,'connected')
 clock+=61_000
 await assert.rejects(auth.token(connection.id),rejection(502,'oauth_outcome_uncertain'))
 await assert.rejects(auth.token(connection.id),rejection(409,'oauth_reauthorization_required'))
 assert.equal(tokenCalls,2,'refresh is not replayed after an uncertain response')
})

test('reauthorization after a failed refresh or restart preserves the upstream and model grants',async()=>{
 const store=memory();let clock=1_000_000,sequence=0
 const fetcher=async(url)=>{
  if(url.endsWith('/oauth/register'))return Response.json({client_id:'client-'+(++sequence)})
  return Response.json({access_token:'access-'+sequence,refresh_token:'refresh-'+sequence,token_type:'Bearer',expires_in:3600})
 }
 let auth=createFishMcpAuth({...store,fetcher,fail,now:()=>clock})
 const start=()=>auth.start({origin:'https://nas.example',trustedTransport:'https',mode:'automatic',principalId:'admin',reauthorize:async()=>true})
 const first=await start(),firstState=new URL(first.authorizationUrl).searchParams.get('state')
 receiveAtNas(auth,'/v1/plugins/model-services/gateway/fish-mcp/callback?state='+firstState+'&code=first')
 const connected=await auth.finish({flowId:first.flowId,principalId:'admin',reauthorize:async()=>true,...trustedNas})
 store.update(root=>{root.upstreams[0].models.push('example');root.accounts=[{allowedModels:['fish-mcp-tts']}];root.fishMcpAuth.connections[0].status='refreshing'})
 auth=createFishMcpAuth({...store,fetcher,fail,now:()=>clock})
 const old=store.read(),connectionId=old.fishMcpAuth.connections[0].id
 await assert.rejects(auth.token(connectionId),rejection(409,'oauth_reauthorization_required'))
 const again=await auth.start({origin:'https://nas.example',trustedTransport:'https',mode:'automatic',sourceId:connected.sourceId,principalId:'admin',reauthorize:async()=>true})
 const state=new URL(again.authorizationUrl).searchParams.get('state')
 receiveAtNas(auth,'/v1/plugins/model-services/gateway/fish-mcp/callback?state='+state+'&code=second')
 const result=await auth.finish({flowId:again.flowId,principalId:'admin',reauthorize:async()=>true,...trustedNas})
 const after=store.read()
 assert.equal(result.sourceId,connected.sourceId);assert.equal(after.upstreams.length,1)
 assert.deepEqual(after.upstreams[0],old.upstreams[0]);assert.deepEqual(after.accounts,old.accounts)
 assert.equal(after.fishMcpAuth.connections[0].id,connectionId)
 assert.equal(await auth.token(connectionId),'access-2')
})

test('only the most recent reauthorization can replace credentials',async()=>{
 const store=memory();let count=0
 const auth=createFishMcpAuth({...store,fail,fetcher:async(url)=>url.endsWith('/oauth/register')?Response.json({client_id:'client-'+(++count)}):Response.json({access_token:'access',token_type:'Bearer',expires_in:3600})})
 const options={origin:'https://nas.example',trustedOrigin:'https://nas.example',trustedTransport:'https',mode:'automatic',principalId:'admin',reauthorize:async()=>true}
 async function receive(started){const state=new URL(started.authorizationUrl).searchParams.get('state');receiveAtNas(auth,'/v1/plugins/model-services/gateway/fish-mcp/callback?state='+state+'&code=ok')}
 const first=await auth.start(options);await receive(first)
 const source=await auth.finish({flowId:first.flowId,...options})
 const older=await auth.start({...options,sourceId:source.sourceId})
 const newer=await auth.start({...options,sourceId:source.sourceId})
 await receive(older);await assert.rejects(auth.finish({flowId:older.flowId,...options}),rejection(409,'upstream_changed'))
 await receive(newer);assert.equal((await auth.finish({flowId:newer.flowId,...options})).sourceId,source.sourceId)
})

test('provider denial is handled without exchanging a code or exposing error details',async()=>{
 const store=memory();let tokenCalls=0
 const auth=createFishMcpAuth({...store,fail,fetcher:async(url)=>{
  if(url.endsWith('/oauth/register'))return Response.json({client_id:'fixture-client'})
  tokenCalls++;throw Error('must not exchange')
 }})
 const options={origin:'https://nas.example',trustedOrigin:'https://nas.example',trustedTransport:'https',mode:'automatic',principalId:'admin',reauthorize:async()=>true}
 const flow=await auth.start(options),state=new URL(flow.authorizationUrl).searchParams.get('state')
 receiveAtNas(auth,'/v1/plugins/model-services/gateway/fish-mcp/callback?state='+state+'&error=access_denied&error_description=private-detail')
 const result=await auth.finish({flowId:flow.flowId,...options})
 assert.deepEqual(result,{status:'denied'});assert.equal(tokenCalls,0)
 assert(!JSON.stringify(store.read()).includes('private-detail'))
})

test('an aborted token exchange stays uncertain and is not repeated',async()=>{
 const store=memory();let exchanges=0,startedExchange
 const reached=new Promise(resolve=>{startedExchange=resolve})
 const auth=createFishMcpAuth({...store,fail,fetcher:async(url,options)=>{
  if(url.endsWith('/oauth/register'))return Response.json({client_id:'fixture-client'})
  exchanges++;startedExchange()
  return new Promise((resolve,reject)=>{
    if(options.signal.aborted)return reject(Error('aborted'))
    options.signal.addEventListener('abort',()=>reject(Error('aborted')),{once:true})
  })
 }})
 const options={origin:'https://nas.example',trustedOrigin:'https://nas.example',trustedTransport:'https',mode:'automatic',principalId:'admin',reauthorize:async()=>true}
 const flow=await auth.start(options),state=new URL(flow.authorizationUrl).searchParams.get('state')
 receiveAtNas(auth,'/v1/plugins/model-services/gateway/fish-mcp/callback?state='+state+'&code=fixture')
 const controller=new AbortController()
 const finish=auth.finish({flowId:flow.flowId,...options,signal:controller.signal})
 await reached;controller.abort()
 await assert.rejects(finish,rejection(502,'oauth_outcome_uncertain'))
 await assert.rejects(auth.finish({flowId:flow.flowId,...options}),rejection(409,'oauth_outcome_uncertain'))
 assert.equal(exchanges,1)
})
