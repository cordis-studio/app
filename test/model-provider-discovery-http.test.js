import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {openIdentityStore} from '@personal-platform/identity-plugin'
import {startApplication} from '../src/application.js'
import {administratorPermissions} from '../src/configuration.js'

test('discovery routes enforce session permissions and add only verified image versions', {timeout:30000},async t=>{
 const directory=await mkdtemp(join(tmpdir(),'cordiss-discovery-http-'))
 const password=randomBytes(24).toString('base64url'),admin={username:'discovery-admin',password},viewer={username:'discovery-viewer',password}
 const identity=openIdentityStore({databasePath:join(directory,'identity/identity.sqlite')})
 await identity.bootstrapAdministrator({...admin,permissions:administratorPermissions})
 const {principal}=await identity.login(admin)
 const group=await identity.createGroup(principal,{name:'Readers',permissions:['device:read']})
 await identity.createSubject(principal,{...viewer,kind:'user',groupIds:[group.id]});identity.close()
 const original=globalThis.fetch,calls=[]
 globalThis.fetch=async (input,options={})=>{
  const url=new URL(input)
  if(url.hostname!=='api.pixai.art')return original(input,options)
  calls.push({path:url.pathname,authorization:options.headers?.Authorization,redirect:options.redirect})
  if(url.pathname==='/v2/generation-model/search')return Response.json({data:[{id:'1',title:'Fixture',type:'SDXL_MODEL',latestAvailableVersionId:'101'}],hasMore:false})
  if(url.pathname==='/v2/generation-model-version/101')return Response.json({id:'101',modelId:'1',modelType:'SDXL_MODEL',status:'available'})
  if(url.pathname==='/v2/generation-model-version/301')return Response.json({id:'301',modelId:'3',modelType:'SDXL_LORA',status:'available'})
  return new Response('{}',{status:404})
 }
 let app
 t.after(async()=>{globalThis.fetch=original;await app?.close();await rm(directory,{recursive:true,force:true})})
 app=await startApplication({port:0,dataDirectory:directory})
 const origin=`http://127.0.0.1:${app.address.port}`
 async function login(credentials){const response=await original(origin+'/v1/plugins/identity/login',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify(credentials)});assert.equal(response.status,200);return response.headers.get('set-cookie').split(';')[0]}
 const cookie=await login(admin),viewerCookie=await login(viewer)
 async function request(path,method='GET',body,session=cookie){return original(origin+'/v1/plugins/model-services/'+path,{method,
  headers:{Origin:origin,Cookie:session,...(body!==undefined?{'Content-Type':'application/json'}:{})},...(body!==undefined?{body:JSON.stringify(body)}:{})})}
 const install=await original(origin+'/v1/plugins/plugin-manager/install',{method:'POST',headers:{Origin:origin,Cookie:cookie,'Content-Type':'application/json'},body:JSON.stringify({id:'model-services'})})
 assert.equal(install.status,200)
 const create=await request('gateway/upstreams','POST',{name:'Fixture',provider:'pixai',baseUrl:'https://api.pixai.art/v2',credential:'fixture-private-key',models:[],enabled:true,capabilities:['images','videos']})
 assert.equal(create.status,200);const id=(await create.json()).upstream.id
 const endpoint='gateway/upstreams/'+id
 assert.equal((await request(endpoint+'/discover','POST',{kind:'models'},viewerCookie)).status,403)
 const discovered=await request(endpoint+'/discover','POST',{kind:'models'});assert.equal(discovered.status,200)
 const listing=await discovered.json();assert.equal(listing.items[0].latestVersionId,'101')
 assert(!JSON.stringify(listing).includes('fixture-private-key'))
 assert.equal((await request(endpoint+'/models','POST',{model:'301'})).status,400)
 const add=await request(endpoint+'/models','POST',{model:'101'});assert.equal(add.status,200)
 const added=(await add.json()).upstream;assert(added.models.includes('101'));assert.deepEqual(added.modelCapabilities['101'],['images'])
 assert(added.models.filter(model=>model!=='101').every(model=>added.modelCapabilities[model]?.includes('videos')))
 assert.equal(added.hasCredential,true);assert(!JSON.stringify(added).includes('fixture-private-key'))
 const videos=await request(endpoint+'/discover','POST',{kind:'videos'});assert.equal(videos.status,200)
 assert((await videos.json()).items.some(item=>item.id==='v3.2'&&!item.supported))
 assert.equal((await request(endpoint+'/models','POST',{model:'v3.2',capability:'videos'})).status,400)
 const video=await request(endpoint+'/models','POST',{model:'v4.0',capability:'videos'});assert.equal(video.status,200)
 assert.deepEqual((await video.json()).upstream.modelCapabilities['v4.0'],['videos'])
 const fake=await request('gateway/upstreams','POST',{name:'Fake',provider:'pixai',baseUrl:'https://api.pixai.art.attacker.invalid/v2',credential:'never-forward',models:[],enabled:true,capabilities:['images']})
 const fakeId=(await fake.json()).upstream.id;const before=calls.length
 assert.equal((await request('gateway/upstreams/'+fakeId+'/discover','POST',{kind:'models'})).status,409)
 assert.equal(calls.length,before);assert(calls.every(call=>call.authorization==='Bearer fixture-private-key'&&call.redirect==='error'))
})
