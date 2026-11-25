import { pixaiReferenceVideoModels } from './pixai.js'

// These endpoints are fixed to their official providers; never forward a stored
// credential to a user-supplied host or follow a redirect.
export const fishCatalog = Object.freeze([
  {id:'s2.1-pro-free', pricing:'free'},
  {id:'s2.1-pro', pricing:'paid'},
  {id:'s2-pro', pricing:'paid'},
  {id:'drama-3', pricing:'paid'},
  {id:'s1', pricing:'paid', deprecated:true},
  {id:'s3-pro', pricing:'unknown'},
])
const numeric = value => typeof value === 'string' && /^\d{1,32}$/.test(value)
const pixaiWebsiteOnlyVideoModels = Object.freeze(['v3.2', 'v3.0.2', 'v3.0', 'v3.0.1', 'v2.7'])
export const configuredFor = (source,id,capability) => source.models.includes(id) &&
  (source.modelCapabilities?.[id] ?? source.capabilities ?? []).includes(capability)
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const clean = (value,max=160) => typeof value === 'string' && value.length <= max && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value) ? value : ''
export const pixaiImageType = value => typeof value === 'string' && /^[A-Z0-9_]{1,64}_MODEL$/.test(value) &&
  !/^(?:VIDEO|UNKNOWN|ANY)_/.test(value) && !/(?:^|_)LORA(?:_|$)/.test(value)
export function officialSource(source,provider) {
  try {
    const url=new URL(source.baseUrl)
    const host=provider==='fish-audio'?'api.fish.audio':'api.pixai.art'
    const path=provider==='fish-audio'?'/v1':'/v2'
    return source.provider===provider && url.protocol==='https:' && url.hostname===host && !url.port &&
      !url.username && !url.password && !url.search && !url.hash && url.pathname.replace(/\/+$/,'')===path
  } catch { return false }
}
async function jsonResponse(response,fail){
  if(!response.ok)fail(502,response.status===401||response.status===403?'provider_unauthorized':'provider_unavailable')
  if(Number(response.headers.get('content-length'))>1024*1024)fail(502,'provider_response_too_large')
  let size=0;const chunks=[]
  for await(const chunk of response.body??[]){size+=chunk.byteLength;if(size>1024*1024)fail(502,'provider_response_too_large');chunks.push(chunk)}
  try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)))}catch{fail(502,'provider_invalid_response')}
}
async function requestJson(fetcher,url,source,signal,fail){
  let response
  try{response=await fetcher(url,{headers:{Authorization:'Bearer '+source.credential,Accept:'application/json'},redirect:'error',signal})}
  catch{fail(502,'provider_unavailable')}
  return jsonResponse(response,fail)
}

// Fish Audio documents API credit separately from its website subscription.
// The response contains account identifiers; return only the credit value.
export async function readFishApiCredit(source,{fetcher,signal,fail}){
  if(!officialSource(source,'fish-audio')||typeof source.credential!=='string'||!source.credential)fail(400,'invalid_input')
  const data=await requestJson(fetcher,'https://api.fish.audio/wallet/self/api-credit',source,signal,fail)
  const credit=data?.credit
  if(typeof credit!=='string'||!/^\-?\d{1,32}(?:\.\d{1,32})?$/.test(credit)||credit.includes(source.credential))
    fail(502,'provider_invalid_response')
  return credit
}
function safeText(source,value,max){
  const text=clean(value,max)
  return source.credential && text.includes(source.credential) ? '' : text
}
function version(item,source){
  if(!plain(item)||!numeric(item.id))return null
  return {id:item.id,modelId:numeric(item.modelId)?item.modelId:null,name:safeText(source,item.name,160),
    modelType:safeText(source,item.modelType,80),status:safeText(source,item.status,40),loraBaseModelType:safeText(source,item.loraBaseModelType,80),
    loraBaseModelId:numeric(item.loraBaseModelId)?item.loraBaseModelId:null}
}
export async function pixaiVersion(source,id,{fetcher,signal,fail}){
  if(!officialSource(source,'pixai')||!source.credential||!numeric(id))fail(400,'invalid_input')
  const data=await requestJson(fetcher,new URL('/v2/generation-model-version/'+id,'https://api.pixai.art'),source,signal,fail)
  const item=version(data,source);if(!item||item.id!==id)fail(502,'provider_invalid_response')
  return item
}
export async function discoverProviderModels(source,input,{fetcher,signal,fail,pageSize=20}){
  if(!plain(input)||Object.keys(input).some(key=>!['kind','keyword','offset','modelId'].includes(key)))fail(400,'invalid_input')
  const kind=input.kind??'models',keyword=input.keyword??'',offset=input.offset??0
  if(!['models','loras','videos','versions'].includes(kind)||typeof keyword!=='string'||keyword.length>120||
      /[\p{Cc}\p{Cf}\p{Cs}]/u.test(keyword)||!Number.isSafeInteger(offset)||offset<0||offset>10000||
      input.modelId!==undefined&&!numeric(input.modelId))fail(400,'invalid_input')
  if(source.provider==='fish-audio'){
    if(!officialSource(source,'fish-audio')||kind!=='models'||offset!==0||input.modelId!==undefined)fail(400,'invalid_input')
    let credit='unknown'
    if(source.credential){
      try{
        const response=await fetcher('https://api.fish.audio/wallet/self/api-credit?check_free_credit=true',{
          headers:{Authorization:'Bearer '+source.credential,Accept:'application/json'},redirect:'error',signal})
        if(response.ok){
          const data=await jsonResponse(response,fail)
          if(typeof data?.credit==='string'&&data.credit.trim()&&Number.isFinite(Number(data.credit))&&typeof data.has_free_credit==='boolean')
            credit=Number(data.credit)>0||data.has_free_credit?'positive':'zero'
        } else await response.body?.cancel()
      }catch{/* Public model catalog remains useful if the account endpoint is unavailable. */}
    }
    const needle=keyword.trim().toLocaleLowerCase()
    return {provider:'fish-audio',kind,credit,items:fishCatalog.filter(item=>item.id.includes(needle))
      .map(item=>({...item,configured:configuredFor(source,item.id,'audio')})),hasMore:false}
  }
  if(!officialSource(source,'pixai'))fail(409,'upstream_unconfigured')
  if(kind==='videos'){
    if(input.modelId!==undefined||offset!==0)fail(400,'invalid_input')
    const needle=keyword.trim().toLocaleLowerCase()
    const supported=pixaiReferenceVideoModels.map(id=>({id,title:id,supported:true,source:'official-api',configured:configuredFor(source,id,'videos')}))
    const website=pixaiWebsiteOnlyVideoModels.map(id=>({id,title:id,supported:false,source:'website-cli',configured:configuredFor(source,id,'videos')}))
    return {provider:'pixai',kind,items:[...supported,...website].filter(item=>item.id.toLocaleLowerCase().includes(needle)),hasMore:false}
  }
  if(!source.credential)fail(409,'upstream_unconfigured')
  if(kind==='versions'){
    if(!input.modelId||keyword)fail(400,'invalid_input')
    const data=await requestJson(fetcher,new URL('/v2/generation-model/'+input.modelId+'/versions','https://api.pixai.art'),source,signal,fail)
    if(!Array.isArray(data)||data.length>500)fail(502,'provider_invalid_response')
    const items=data.map(item=>version(item,source)).filter(Boolean)
    return {provider:'pixai',kind,items:items.slice(offset,offset+20)
      .map(item=>({...item,configured:configuredFor(source,item.id,'images'),supported:pixaiImageType(item.modelType)&&item.status==='available'})),
      hasMore:offset+20<items.length,offset}
  }
  if(input.modelId!==undefined)fail(400,'invalid_input')
  const url=new URL('/v2/generation-model/search','https://api.pixai.art')
  url.searchParams.set('usageType',kind==='models'?'MODEL':'LORA');url.searchParams.set('size',String(Math.min(50,Math.max(1,pageSize))));url.searchParams.set('offset',String(offset))
  if(keyword.trim())url.searchParams.set('keyword',keyword.trim())
  const data=await requestJson(fetcher,url,source,signal,fail)
  if(!plain(data)||!Array.isArray(data.data)||data.data.length>50||typeof data.hasMore!=='boolean')fail(502,'provider_invalid_response')
  const items=data.data.filter(item=>plain(item)&&numeric(item.id)).map(item=>{
    const latest=numeric(item.latestAvailableVersionId)?item.latestAvailableVersionId:null
    const type=safeText(source,item.type,80)
    return {id:item.id,title:safeText(source,item.title,160)||item.id,type,latestVersionId:latest,
      permittedUse:safeText(source,item.permittedUse,40),configured:kind==='models'&&Boolean(latest&&configuredFor(source,latest,'images')),
      supported:kind==='models'&&Boolean(latest)&&pixaiImageType(type),
      loraBaseModelTypes:Array.isArray(item.loraBaseModelTypes)?item.loraBaseModelTypes.map(value=>safeText(source,value,80)).filter(Boolean).slice(0,30):[]}
  })
  return {provider:'pixai',kind,items,hasMore:data.hasMore,offset}
}
