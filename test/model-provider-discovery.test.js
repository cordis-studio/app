import assert from 'node:assert/strict'
import test from 'node:test'
import {registerModelGateway} from '../plugins/model-services/gateway.js'

test('provider discovery is read-only, bounded and restricted to verified accounts', async () => {
 const root={version:1,modelCredentialsVersion:1,pixaiLoraPolicyVersion:1,modelCredentialPending:[],upstreams:[
  {id:'fish',provider:'fish-audio',baseUrl:'https://api.fish.audio/v1/',credential:'fish-fixture',models:['s2.1-pro-free'],enabled:true,capabilities:['audio'],modelCapabilities:{}},
  {id:'pixai',provider:'pixai',baseUrl:'https://api.pixai.art/v2/',credential:'pixai-fixture',models:['100'],enabled:true,capabilities:['images','videos'],modelCapabilities:{'100':['images']}},
  {id:'fake',provider:'pixai',baseUrl:'https://api.pixai.art.attacker.invalid/v2/',credential:'do-not-send',models:[],enabled:true,capabilities:['images']},
 ],keys:[],records:[],totals:{},accounts:[],jobs:[],oauthSessions:[],modelScopes:[],modelGroupPolicies:[]}
 const routes=new Map(),calls=[]
 const ctx={route:(name,_options,handler)=>routes.set(name,handler),effect:()=>{},respond:(status,body)=>({status,body}),
  pluginState:{read:()=>structuredClone(root),update:fn=>fn(root)}}
 const fetcher=async (input,options)=>{
  const url=new URL(input);calls.push({host:url.host,path:url.pathname,query:url.searchParams,authorization:options.headers.Authorization,redirect:options.redirect})
  if(url.hostname==='api.fish.audio')return Response.json({credit:'0',has_free_credit:false})
  if(url.pathname==='/v2/generation-model/search')return Response.json({data:[{id:'1',title:'Model A',type:'SDXL_MODEL',latestAvailableVersionId:'101',permittedUse:'PERSONAL'},
   {id:'2',title:'Unsupported',type:'VIDEO_MODEL',latestAvailableVersionId:'102'},
   {id:'3',title:'pixai-fixture',type:'SDXL_MODEL',latestAvailableVersionId:'103'}],hasMore:true})
  if(url.pathname==='/v2/generation-model/1/versions')return Response.json([{id:'101',modelId:'1',name:'v1',modelType:'SDXL_MODEL',status:'available'},
   {id:'103',modelId:'1',name:'old',modelType:'SDXL_MODEL',status:'archived'}])
  if(url.pathname==='/v2/generation-model/9/versions')return Response.json(Array.from({length:25},(_,index)=>({
   id:String(200+index),modelId:'9',name:'version',modelType:'SDXL_MODEL',status:'available'})))
  if(url.pathname==='/v2/generation-model-version/101')return Response.json({id:'101',modelId:'1',modelType:'SDXL_MODEL',status:'available'})
  if(url.pathname==='/v2/generation-model-version/104')return Response.json({id:'104',modelId:'1',modelType:'SDXL_LORA',status:'available'})
  if(url.pathname==='/v2/generation-model-version/105'){
   root.upstreams[1].credential='changed-fixture'
   return Response.json({id:'105',modelId:'1',modelType:'SDXL_MODEL',status:'available'})
  }
  return new Response('{}',{status:404})
 }
 registerModelGateway(ctx,{fetcher})
 const principal={kind:'user',credential:{kind:'session'},permissions:['device:read','plugins:develop']}
 const context=(id,input,reauthorize=async()=>true)=>({params:{id},input,principal,reauthorize,signal:new AbortController().signal})
 const discover=routes.get('gateway/upstreams/:id/discover'),add=routes.get('gateway/upstreams/:id/models')
 assert(discover&&add)
 const original=structuredClone(root)
 const fish=await discover({},context('fish',{}))
 assert.equal(fish.credit,'zero');assert.equal(fish.items.find(item=>item.id==='s2.1-pro-free').configured,true)
 assert.equal(fish.items.find(item=>item.id==='s2.1-pro').pricing,'paid')
 assert.deepEqual(root,original)
 const pixai=await discover({},context('pixai',{kind:'models',keyword:'Model',offset:20}))
 assert.equal(pixai.hasMore,true);assert.equal(pixai.items[0].supported,true);assert.equal(pixai.items[1].supported,false)
 assert.equal(calls.at(-1).query.get('usageType'),'MODEL');assert.equal(calls.at(-1).query.get('offset'),'20')
 const loras=await discover({},context('pixai',{kind:'loras'}));assert.equal(loras.items[0].supported,false)
 const videos=await discover({},context('pixai',{kind:'videos'}))
 assert.equal(videos.items.find(item=>item.id==='tbkv1.0.1').supported,true)
 assert.equal(videos.items.find(item=>item.id==='v3.2').source,'website-cli')
 assert.equal(videos.items.find(item=>item.id==='v3.2').supported,false)
 const versions=await discover({},context('pixai',{kind:'versions',modelId:'1'}))
 assert.deepEqual(versions.items.map(item=>item.supported),[true,false])
 const versionPage=await discover({},context('pixai',{kind:'versions',modelId:'9',offset:0}))
 const versionPageTwo=await discover({},context('pixai',{kind:'versions',modelId:'9',offset:20}))
 assert.equal(versionPage.items.length,20);assert.equal(versionPage.hasMore,true)
 assert.equal(versionPageTwo.items.length,5);assert.equal(versionPageTwo.hasMore,false)
 assert.equal((await discover({},context('fake',{}))).status,409)
 assert.equal((await discover({},context('pixai',{kind:'versions',modelId:'../secret'}))).status,400)
 assert(calls.every(call=>['api.fish.audio','api.pixai.art'].includes(call.host)&&call.redirect==='error'))
 assert(!JSON.stringify({fish,pixai,loras,versions}).includes('fixture'))
 const forbidden=await discover({}, {...context('fish',{}),principal:{...principal,permissions:['device:read']}})
 assert.equal(forbidden.status,403)
 const denied=await add({},context('pixai',{model:'104'}));assert.equal(denied.status,400)
 const stale=await add({},context('pixai',{model:'105'}));assert.equal(stale.status,409)
 assert.equal(root.upstreams[1].models.includes('105'),false);root.upstreams[1].credential='pixai-fixture'
 const added=await add({},context('pixai',{model:'101'}));assert(added.upstream.models.includes('100'));assert(added.upstream.models.includes('101'))
 assert.deepEqual(root.upstreams[1].modelCapabilities['100'],['images']);assert.deepEqual(root.upstreams[1].modelCapabilities['101'],['images'])
 assert.equal(root.upstreams[1].credential,'pixai-fixture')
 await add({},context('pixai',{model:'101'}));assert.equal(root.upstreams[1].models.filter(value=>value==='101').length,1)
 assert.equal((await add({},context('pixai',{model:'v3.2',capability:'videos'}))).status,400)
 await add({},context('pixai',{model:'v4.0',capability:'videos'}))
 assert.deepEqual(root.upstreams[1].modelCapabilities['v4.0'],['videos'])
 let checks=0
 const revoked=await add({},context('fish',{model:'s2.1-pro'},async()=>++checks===1))
 assert.equal(revoked.status,403);assert.deepEqual(root.upstreams[0].models,['s2.1-pro-free'])
 const fishAdded=await add({},context('fish',{model:'s2.1-pro'}))
 assert.deepEqual(fishAdded.upstream.models,['s2.1-pro-free','s2.1-pro'])
 assert.equal(root.upstreams[0].credential,'fish-fixture')
})
