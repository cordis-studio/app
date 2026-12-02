import {createHash,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto'
import {permitsTrustedTransport} from '@cordiss/plugin-sdk/server'

const ISSUER='https://api.fish.audio'
const RESOURCE=ISSUER+'/mcp'
const AUTHORIZATION='https://fish.audio/oauth/authorize'
const CALLBACK='/v1/plugins/model-services/gateway/fish-mcp/callback'
const MANUAL_REDIRECT='http://127.0.0.1:14573/fish-mcp/callback'
const lifetime=10*60*1000
const deadline=signal=>AbortSignal.any([signal,AbortSignal.timeout(20000)].filter(Boolean))
const random=()=>randomBytes(32).toString('base64url')
const digest=value=>createHash('sha256').update(value).digest('hex')
const validSecret=value=>typeof value==='string'&&value.length>0&&value.length<=8192&&!/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)
const safeEqual=(a,b)=>typeof a==='string'&&typeof b==='string'&&a.length===b.length&&timingSafeEqual(Buffer.from(a),Buffer.from(b))
function authState(root){
  root.fishMcpAuth??={flows:[],connections:[]}
  if(!Array.isArray(root.fishMcpAuth.flows)||!Array.isArray(root.fishMcpAuth.connections))throw new Error('Invalid Fish MCP state')
  return root.fishMcpAuth
}
function cleanFlows(root,now){const state=authState(root);state.flows=state.flows.filter(flow=>flow.expiresAt>now)}
function callbackAddress(origin,mode,transport,fail){
  if(mode==='manual')return MANUAL_REDIRECT
  if(mode!=='automatic')fail(400,'invalid_input')
  if(!permitsTrustedTransport(origin,transport,{allowLoopbackHttp:true}))fail(400,'invalid_origin')
  let url
  try{url=new URL(origin)}catch{fail(400,'invalid_origin')}
  const loopback=url.hostname==='localhost'||url.hostname==='127.0.0.1'||url.hostname==='[::1]'
  if(url.origin!==origin||url.username||url.password||!(url.protocol==='https:'||url.protocol==='http:'&&loopback))fail(400,'invalid_origin')
  return new URL(CALLBACK,url.origin).href
}
async function postJson(fetcher,path,body,signal,fail){
  let response
  try{response=await fetcher(ISSUER+path,{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json'},
    body:JSON.stringify(body),redirect:'error',signal:deadline(signal)})}catch{fail(502,'oauth_unavailable')}
  if(!response.ok){await response.body?.cancel();fail(502,'oauth_registration_failed')}
  return boundedJson(response,fail)
}
async function boundedJson(response,fail){
  if(Number(response.headers.get('content-length'))>65536)fail(502,'oauth_invalid_response')
  let length=0;const chunks=[]
  for await(const chunk of response.body??[]){length+=chunk.byteLength;if(length>65536)fail(502,'oauth_invalid_response');chunks.push(chunk)}
  try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)))}catch{fail(502,'oauth_invalid_response')}
}
async function exchange(fetcher,body,signal,fail){
  let response
  try{response=await fetcher(ISSUER+'/oauth/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded',Accept:'application/json'},
    body:new URLSearchParams(body),redirect:'error',signal:deadline(signal)})}catch{fail(502,'oauth_outcome_uncertain')}
  if(!response.ok){await response.body?.cancel();fail(response.status===400||response.status===401?409:502,'oauth_exchange_failed')}
  const value=await boundedJson(response,fail)
  if(!validSecret(value?.access_token)||value.token_type?.toLowerCase()!=='bearer'||
    value.refresh_token!==undefined&&!validSecret(value.refresh_token)||
    value.scope!==undefined&&(typeof value.scope!=='string'||!value.scope.split(/\s+/).includes('mcp'))||
    value.expires_in!==undefined&&(!Number.isFinite(value.expires_in)||value.expires_in<=0||value.expires_in>31536000))fail(502,'oauth_invalid_response')
  return value
}
function callbackParts(value,redirect,fail){
  let url,expected
  try{url=new URL(value);expected=new URL(redirect)}catch{fail(400,'invalid_callback')}
  if(url.origin!==expected.origin||url.pathname!==expected.pathname||url.username||url.password||url.hash||
    url.searchParams.getAll('state').length!==1||url.searchParams.getAll('code').length>1||
    url.searchParams.getAll('error').length>1||url.searchParams.has('code')===url.searchParams.has('error')||
    [...url.searchParams.keys()].some(name=>!['state','code','iss','error','error_description','error_uri'].includes(name))||
    url.searchParams.getAll('error_description').length>1||url.searchParams.getAll('error_uri').length>1||
    url.searchParams.getAll('iss').length>1||url.searchParams.has('iss')&&url.searchParams.get('iss')!==ISSUER)fail(400,'invalid_callback')
  const state=url.searchParams.get('state'),code=url.searchParams.get('code'),error=url.searchParams.get('error')
  if(!/^[A-Za-z0-9_-]{43}$/.test(state)||code!==null&&!validSecret(code)||
      error!==null&&(!/^[A-Za-z0-9_.-]{1,128}$/.test(error)||url.searchParams.get('error_description')?.length>1024||
        url.searchParams.get('error_uri')?.length>2048))fail(400,'invalid_callback')
  return {state,code,denied:error!==null}
}

export function createFishMcpAuth({read,update,fetcher=fetch,probe,fail,now=Date.now}){
  const refreshing=new Map()
  async function start({origin,mode,trustedTransport,principalId,reauthorize,signal,sourceId}){
    const redirect=callbackAddress(origin,mode,trustedTransport,fail)
    const existing=read(),existingAuth=authState(existing),current=now()
    const prior=sourceId===undefined?null:existing.upstreams.find(item=>item.id===sourceId&&item.provider==='fish-mcp')
    const priorConnection=prior&&existingAuth.connections.find(item=>item.id===prior.fishMcpConnectionId)
    if(sourceId!==undefined&&(!prior||!priorConnection))fail(404,'not_found')
    if(!prior&&(existingAuth.connections.length||existing.upstreams.some(item=>item.provider==='fish-mcp')))fail(409,'already_connected')
    const active=existingAuth.flows.filter(flow=>flow.expiresAt>current)
    if(active.length>=20||active.filter(flow=>flow.ownerId===principalId).length>=4)fail(429,'oauth_flow_limit')
    const verifier=random()+random(),state=random(),handle=random()
    const challenge=createHash('sha256').update(verifier).digest('base64url')
    const metadata=await postJson(fetcher,'/oauth/register',{client_name:'CordisS Fish Audio',redirect_uris:[redirect],
      grant_types:['authorization_code','refresh_token'],response_types:['code'],token_endpoint_auth_method:'none',scope:'mcp'},signal,fail)
    if(!validSecret(metadata?.client_id)||metadata.client_secret)fail(502,'oauth_invalid_response')
    if(!await reauthorize())fail(403,'forbidden')
    update(root=>{
      cleanFlows(root,now());const data=authState(root)
      if(data.flows.length>=20||data.flows.filter(flow=>flow.ownerId===principalId).length>=4)fail(429,'oauth_flow_limit')
      let replacement
      if(prior){
        const source=root.upstreams.find(item=>item.id===prior.id&&item.provider==='fish-mcp')
        const connection=data.connections.find(item=>item.id===priorConnection.id)
        if(!source||!connection||source.fishMcpConnectionId!==connection.id)fail(409,'upstream_changed')
        const generation=randomUUID();connection.reauthGeneration=generation
        replacement={sourceId:source.id,connectionId:connection.id,generation}
      }else if(data.connections.length||root.upstreams.some(item=>item.provider==='fish-mcp'))fail(409,'already_connected')
      data.flows.push({id:randomUUID(),handleHash:digest(handle),stateHash:digest(state),ownerId:principalId,
        clientId:metadata.client_id,redirect,verifier,status:'waiting',expiresAt:now()+lifetime,...(replacement&&{replacement})})
    })
    const url=new URL(AUTHORIZATION)
    for(const [name,value] of Object.entries({response_type:'code',client_id:metadata.client_id,redirect_uri:redirect,
      scope:'mcp',state,code_challenge:challenge,code_challenge_method:'S256',resource:RESOURCE}))url.searchParams.set(name,value)
    return {flowId:handle,authorizationUrl:url.href,mode,redirectUri:redirect}
  }
  function receive(callbackUrl,trustedOrigin,trustedTransport){
    if(!permitsTrustedTransport(trustedOrigin,trustedTransport,{allowLoopbackHttp:true}))fail(400,'invalid_callback')
    if(typeof callbackUrl!=='string'||callbackUrl.length>4096)fail(400,'invalid_callback')
    const url=new URL(callbackUrl,'http://127.0.0.1')
    if(url.pathname!==CALLBACK)fail(400,'invalid_callback')
    const parts=callbackParts(url.href,'http://127.0.0.1'+CALLBACK,fail)
    update(root=>{cleanFlows(root,now());const flow=authState(root).flows.find(item=>safeEqual(item.stateHash,digest(parts.state)))
      if(!flow||flow.status!=='waiting'||flow.redirect!==trustedOrigin+CALLBACK)fail(400,'invalid_callback')
      if(parts.denied)flow.status='denied'
      else{flow.code=parts.code;flow.status='received'}})
    return {ok:true}
  }
  async function finish({flowId,callbackUrl,principalId,reauthorize,signal,trustedOrigin,trustedTransport}){
    if(!/^[A-Za-z0-9_-]{43}$/.test(flowId??'')||callbackUrl!==undefined&&(typeof callbackUrl!=='string'||callbackUrl.length>4096))fail(400,'invalid_input')
    let claimed
    update(root=>{
      cleanFlows(root,now());const data=authState(root)
      const flow=data.flows.find(item=>safeEqual(item.handleHash,digest(flowId))&&item.ownerId===principalId)
      if(!flow)fail(404,'not_found')
      if(flow.redirect!==MANUAL_REDIRECT&&(!permitsTrustedTransport(trustedOrigin,trustedTransport,{allowLoopbackHttp:true})||
        flow.redirect!==trustedOrigin+CALLBACK))fail(400,'invalid_callback')
      if(flow.status==='completed'){claimed={done:true,sourceId:flow.sourceId};return}
      if(flow.status==='denied'){claimed={denied:true};return}
      if(flow.status==='exchanging'||flow.status==='uncertain')fail(409,'oauth_outcome_uncertain')
      if(callbackUrl!==undefined){if(flow.redirect!==MANUAL_REDIRECT)fail(400,'invalid_callback')
        const parts=callbackParts(callbackUrl,flow.redirect,fail)
        if(!safeEqual(flow.stateHash,digest(parts.state))||flow.status!=='waiting')fail(400,'invalid_callback')
        if(parts.denied){flow.status='denied';claimed={denied:true};return}
        flow.code=parts.code;flow.status='received'}
      if(flow.status==='waiting'){claimed={waiting:true};return}
      if(flow.status!=='received'||!validSecret(flow.code))fail(400,'invalid_callback')
      if(flow.replacement){
        const source=root.upstreams.find(item=>item.id===flow.replacement.sourceId&&item.provider==='fish-mcp')
        const connection=data.connections.find(item=>item.id===flow.replacement.connectionId)
        if(!source||!connection||source.fishMcpConnectionId!==connection.id||connection.reauthGeneration!==flow.replacement.generation)fail(409,'upstream_changed')
      }else if(data.connections.length||root.upstreams.some(item=>item.provider==='fish-mcp'))fail(409,'already_connected')
      flow.status='exchanging';claimed={id:flow.id,code:flow.code,clientId:flow.clientId,redirect:flow.redirect,verifier:flow.verifier,replacement:flow.replacement}
    })
    if(claimed.done)return {status:'connected',sourceId:claimed.sourceId}
    if(claimed.denied)return {status:'denied'}
    if(claimed.waiting)return {status:'waiting'}
    let value
    try{value=await exchange(fetcher,{grant_type:'authorization_code',client_id:claimed.clientId,code:claimed.code,
      redirect_uri:claimed.redirect,code_verifier:claimed.verifier,resource:RESOURCE},signal,fail)}
    catch(error){update(root=>{const flow=authState(root).flows.find(item=>item.id===claimed.id);if(flow?.status==='exchanging'){flow.status='uncertain';delete flow.code}});throw error}
    if(!await reauthorize()){update(root=>{const flow=authState(root).flows.find(item=>item.id===claimed.id);if(flow){flow.status='uncertain';delete flow.code}});fail(403,'forbidden')}
    const sourceId=update(root=>{
      const data=authState(root),flow=data.flows.find(item=>item.id===claimed.id)
      if(!flow||flow.status!=='exchanging')fail(409,'upstream_changed')
      if(claimed.replacement){
        const target=root.upstreams.find(item=>item.id===claimed.replacement.sourceId&&item.provider==='fish-mcp')
        const connection=data.connections.find(item=>item.id===claimed.replacement.connectionId)
        if(!target||!connection||target.fishMcpConnectionId!==connection.id||connection.reauthGeneration!==claimed.replacement.generation)fail(409,'upstream_changed')
        Object.assign(connection,{clientId:claimed.clientId,grantId:randomUUID(),accessToken:value.access_token,refreshToken:value.refresh_token??null,
          expiresAt:now()+(value.expires_in??300)*1000,status:'ready'})
        delete connection.reauthGeneration
        flow.status='completed';flow.sourceId=target.id;delete flow.code;delete flow.verifier
        return target.id
      }
      if(data.connections.length||root.upstreams.some(item=>item.provider==='fish-mcp'))fail(409,'upstream_changed')
      const id=randomUUID(),connectionId=randomUUID()
      data.connections.push({id:connectionId,clientId:claimed.clientId,grantId:randomUUID(),accessToken:value.access_token,refreshToken:value.refresh_token??null,
        expiresAt:now()+(value.expires_in??300)*1000,status:'ready'})
      root.upstreams.push({id,name:'Fish Audio · 网页套餐',provider:'fish-mcp',baseUrl:RESOURCE+'/',credential:null,
        fishMcpConnectionId:connectionId,models:['fish-mcp-tts'],enabled:true,capabilities:['audio'],modelCapabilities:{'fish-mcp-tts':['audio']},createdAt:new Date(now()).toISOString()})
      flow.status='completed';flow.sourceId=id;delete flow.code;delete flow.verifier
      return id
    })
    return {status:'connected',sourceId,refreshable:Boolean(value.refresh_token)}
  }
  async function token(connectionId,signal){
    const active=refreshing.get(connectionId);if(active)return active
    const run=(async()=>{
      const connection=authState(read()).connections.find(item=>item.id===connectionId)
      if(!connection||connection.status!=='ready'||!validSecret(connection.accessToken))fail(409,'oauth_reauthorization_required')
      if(Number.isFinite(connection.expiresAt)&&connection.expiresAt>now()+60000)return connection.accessToken
      if(!validSecret(connection.refreshToken))fail(409,'oauth_reauthorization_required')
      // A known outage before dispatch must not invalidate a refresh token.
      if(probe){try{await probe(signal)}catch{fail(502,'oauth_unavailable')}}
      update(root=>{const current=authState(root).connections.find(item=>item.id===connectionId)
        if(!current||current.status!=='ready'||current.refreshToken!==connection.refreshToken||
          current.clientId!==connection.clientId||current.grantId!==connection.grantId)fail(409,'oauth_reauthorization_required')
        current.status='refreshing'})
      let value
      try{value=await exchange(fetcher,{grant_type:'refresh_token',client_id:connection.clientId,refresh_token:connection.refreshToken,resource:RESOURCE},signal,fail)}
      catch(error){update(root=>{const current=authState(root).connections.find(item=>item.id===connectionId)
        if(current?.status==='refreshing'&&current.refreshToken===connection.refreshToken&&
          current.clientId===connection.clientId&&current.grantId===connection.grantId)current.status='reauthorization_required'});throw error}
      update(root=>{const current=authState(root).connections.find(item=>item.id===connectionId)
        if(!current||current.status!=='refreshing'||current.refreshToken!==connection.refreshToken||
          current.clientId!==connection.clientId||current.grantId!==connection.grantId)fail(409,'oauth_reauthorization_required')
        current.accessToken=value.access_token;current.refreshToken=value.refresh_token??connection.refreshToken
        current.expiresAt=now()+(value.expires_in??300)*1000;current.status='ready'})
      return value.access_token
    })()
    refreshing.set(connectionId,run)
    try{return await run}finally{refreshing.delete(connectionId)}
  }
  return {start,receive,finish,token}
}
