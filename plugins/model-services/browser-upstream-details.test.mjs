import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {chromium} from 'playwright-core'
import {openIdentityStore} from '@personal-platform/identity-plugin'
import {startApplication} from '../../src/application.js'
import {administratorPermissions} from '../../src/configuration.js'
import {testWebRootOption} from './test-toolbar-helpers.mjs'

// All providers and models in this test are fixtures. No upstream is contacted.
test('upstream cards lead to details and distinguish discovery from configured models', {timeout:60000},async t=>{
 const directory=await mkdtemp(join(tmpdir(),'cordiss-upstream-detail-'))
 const credentials={username:'detail-admin',password:randomBytes(24).toString('base64url')}
 const identity=openIdentityStore({databasePath:join(directory,'identity/identity.sqlite')})
 await identity.bootstrapAdministrator({...credentials,permissions:administratorPermissions});identity.close()
 const app=await startApplication({port:0,dataDirectory:directory},testWebRootOption())
 const executablePath=process.env.CORDISS_CHROME_PATH??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':undefined)
 const browser=await chromium.launch(executablePath?{executablePath}:{channel:'chrome'})
 t.after(async()=>{await browser.close();await app.close();await rm(directory,{recursive:true,force:true})})
 const origin=`http://127.0.0.1:${app.address.port}`
 const source=(id,name,provider,baseUrl,hasCredential,models)=>({id,name,provider,baseUrl,hasCredential,models,enabled:true,
  capabilities:provider==='fish-audio'?['audio']:provider==='pixai'?['images','videos']:['chat'],modelCapabilities:{}})
 const upstreams=[source('fish','Fish Audio','fish-audio','https://api.fish.audio/v1/',true,['s2.1-pro-free']),
  source('pixai','PixAI','pixai','https://api.pixai.art/v2/',true,['100']),
  source('custom','自定义服务','openai-compatible','https://custom.example.invalid/v1/',false,[]),
  source('openai','OpenAI','openai-compatible','https://api.openai.com/v1/',false,['model-x'])]
 const calls=[]
 async function fixtures(page){
  await page.route('**/v1/plugins/model-services/gateway/overview',route=>route.fulfill({json:{available:true,canManage:true,managedAvailable:true,counts:{},usage:{}}}))
  await page.route('**/v1/plugins/model-services/gateway/upstreams',route=>route.fulfill({json:{canManage:true,upstreams}}))
  await page.route('**/v1/plugins/model-services/gateway/upstreams/*/discover',route=>{
   const body=route.request().postDataJSON(),id=new URL(route.request().url()).pathname.split('/').at(-2)
   calls.push({id,body})
   if(id==='fish')return route.fulfill({json:{provider:'fish-audio',kind:'models',credit:'zero',hasMore:false,items:[
    {id:'s2.1-pro-free',pricing:'free',configured:true},{id:'s2.1-pro',pricing:'paid',configured:upstreams[0].models.includes('s2.1-pro')}]}})
   if(body.kind==='versions')return route.fulfill({json:{provider:'pixai',kind:'versions',hasMore:false,items:body.modelId==='3' ? [
    {id:'301',name:'LoRA v1',modelType:'SDXL_LORA',status:'available',supported:false,configured:false}] : [
    {id:'101',name:'v1',modelType:'SDXL_MODEL',status:'available',supported:true,configured:upstreams[1].models.includes('101')}]}})
   if(body.kind==='loras')return route.fulfill({json:{provider:'pixai',kind:'loras',hasMore:false,offset:0,items:[
    {id:'3',title:'示例 LoRA',type:'SDXL_LORA',latestVersionId:'301',supported:false,configured:false,loraBaseModelTypes:['SDXL_MODEL']}]}})
   if(body.kind==='videos')return route.fulfill({json:{provider:'pixai',kind:'videos',hasMore:false,items:[
    {id:'tbkv1.0',title:'tbkv1.0',source:'official-api',supported:true,configured:false},
    {id:'v3.2',title:'v3.2',source:'website-cli',supported:false,configured:false}]}})
   if(body.keyword==='many')return route.fulfill({json:{provider:'pixai',kind:'models',hasMore:true,offset:0,
    items:Array.from({length:20},(_,index)=>({id:String(1000+index),title:`很长的模拟模型名称 ${index}`,
      type:'SDXL_MODEL',latestVersionId:String(2000+index),supported:true,configured:false}))}})
   return route.fulfill({json:{provider:'pixai',kind:'models',hasMore:true,offset:body.offset??0,items:[
    {id:'1',title:'示例模型',type:'SDXL_MODEL',latestVersionId:'101',supported:true,configured:upstreams[1].models.includes('101'),permittedUse:'PERSONAL'},
    {id:'2',title:'示例视频模型',type:'VIDEO_MODEL',latestVersionId:'102',supported:false,configured:false}]}})
  })
  await page.route('**/v1/plugins/model-services/gateway/upstreams/*/models',route=>{
   const id=new URL(route.request().url()).pathname.split('/').at(-2),{model,capability}=route.request().postDataJSON()
   const item=upstreams.find(source=>source.id===id);if(!item.models.includes(model))item.models.push(model)
   calls.push({id,added:model,capability});return route.fulfill({json:{upstream:item}})
  })
 }
 async function login(page){await fixtures(page);await page.goto(origin+'/#settings/plugins')
  await page.getByLabel('用户名',{exact:true}).fill(credentials.username);await page.getByLabel('密码',{exact:true}).fill(credentials.password)
  await page.getByRole('button',{name:'登录',exact:true}).click();await page.getByRole('button',{name:'登录',exact:true}).waitFor({state:'hidden'})}
 async function capture(page,name){
  if(!process.env.CORDISS_CAPTURE_UI)return
  await page.evaluate(()=>{
   for(const node of document.querySelectorAll('.gateway-item-url, .gateway-detail-properties > div:first-child dd')){
    node.dataset.captureOriginal=node.textContent;node.textContent='https://service.example.invalid/v1'
   }
   const note=document.createElement('div');note.dataset.captureNotice='true';note.textContent='模拟数据'
   note.style.cssText='font-size:.75rem;color:var(--muted);line-height:1'
   document.querySelector('.gateway-page').prepend(note)
  })
  const outputName=name.replace(/\.png$/, (process.env.CORDISS_CAPTURE_SUFFIX??'')+'.png')
  await page.screenshot({path:join(process.cwd(),'work',outputName)})
  await page.evaluate(()=>{for(const node of document.querySelectorAll('[data-capture-original]')){
   node.textContent=node.dataset.captureOriginal;delete node.dataset.captureOriginal
  }document.querySelector('[data-capture-notice]')?.remove()})
 }
 const page=await browser.newPage({locale:'zh-CN',viewport:{width:1280,height:850}});await page.emulateMedia({reducedMotion:'reduce'});await login(page)
 const errors=[];page.on('pageerror',error=>errors.push(error.message))
 assert.equal((await page.request.post(origin+'/v1/plugins/plugin-manager/install',{headers:{Origin:origin},data:{id:'model-services'}})).status(),200)
 await page.reload();await page.goto(origin+'/#/app/plugins/model-services/upstreams')
 const cards=page.locator('.gateway-upstream-cards > .gateway-card');await cards.first().waitFor();assert.equal(await cards.count(),4)
 assert.equal(await page.getByText('已配置凭据',{exact:true}).count(),0)
 assert.equal(await cards.filter({hasText:'自定义服务'}).getByText('缺少 API 密钥').count(),0)
 assert.equal(await cards.filter({hasText:'OpenAI'}).getByText('缺少 API 密钥').count(),1)
 const geometry=await cards.first().evaluate(element=>{const card=element.getBoundingClientRect(),body=element.querySelector('.gateway-upstream-content').getBoundingClientRect();return {aligned:Math.abs(card.x+16-body.x)<2}})
 assert.equal(geometry.aligned,true)
 await capture(page,'upstream-list-fixture-sanitized.png')
 await cards.first().getByRole('link',{name:/查看上游详情/}).click()
 await page.getByRole('tab',{name:'模型'}).waitFor();await page.getByText('查询到的 API 额度为零。网页订阅与 API 额度分开，付费模型以实际调用结果为准。').waitFor()
 await page.getByText('s2.1-pro-free',{exact:true}).first().waitFor()
 await page.reload();await page.getByRole('tab',{name:'模型'}).waitFor()
 await capture(page,'upstream-fish-fixture-sanitized.png')
 await page.getByRole('button',{name:'加入网关 · s2.1-pro'}).click()
 await page.waitForFunction(()=>document.querySelector('.gateway-model-catalog')?.textContent?.includes('s2.1-pro'))
 assert(calls.some(call=>call.id==='fish'&&call.added==='s2.1-pro'))
 await page.goBack();await cards.first().waitFor();assert.equal(await page.getByText('已配置凭据',{exact:true}).count(),0)
 await cards.filter({hasText:'PixAI'}).getByRole('link',{name:/查看上游详情/}).click()
 await page.getByText('示例模型',{exact:true}).waitFor()
 await capture(page,'upstream-pixai-fixture-sanitized.png')
 const discoverySearch=page.getByRole('searchbox',{name:'搜索模型或 LoRA'})
 await discoverySearch.fill('many');await discoverySearch.press('Enter')
 await page.getByText('很长的模拟模型名称 19',{exact:true}).waitFor()
 assert.equal(await page.locator('.gateway-discovery-row').count(),20)
 const headerBefore=await page.locator('header.app-header').boundingBox()
 await page.locator('.gateway-detail-scroll').evaluate(node=>{node.scrollTop=node.scrollHeight})
 assert((await page.locator('.gateway-detail-scroll').evaluate(node=>node.scrollTop))>0)
 const headerAfter=await page.locator('header.app-header').boundingBox()
 assert(headerBefore&&headerAfter&&Math.abs(headerBefore.y-headerAfter.y)<1)
 assert.equal(await page.locator('.gateway-detail-scroll').evaluate(node=>node.scrollWidth<=node.clientWidth),true)
 await discoverySearch.fill('');await discoverySearch.press('Enter');await page.getByText('示例模型',{exact:true}).waitFor()
 assert.equal(await page.getByText('不能作为图片基础模型接入',{exact:true}).count(),1)
 await page.getByRole('button',{name:'查看版本 · 示例模型'}).click();await page.getByText('v1',{exact:true}).waitFor()
 await page.getByRole('button',{name:'加入网关 · v1'}).click()
 await page.waitForFunction(()=>document.querySelector('.gateway-model-catalog')?.textContent?.includes('101'))
 await page.locator('.gateway-discovery-row').filter({hasText:'v1'}).getByText('已接入',{exact:true}).waitFor()
 upstreams[1].models=upstreams[1].models.filter(model=>model!=='101')
 await page.evaluate(()=>window.dispatchEvent(new Event('focus')))
 await page.getByRole('button',{name:'加入网关 · v1'}).waitFor()
 await page.getByRole('button',{name:'加入网关 · v1'}).click()
 await page.waitForFunction(()=>document.querySelector('.gateway-model-catalog')?.textContent?.includes('101'))
 await page.getByRole('button',{name:'返回发现结果'}).click();await page.getByRole('button',{name:'LoRA',exact:true}).click()
 await page.getByText('示例 LoRA',{exact:true}).waitFor();await page.getByText(/LoRA 作为图片生成请求的参数使用/).waitFor()
 assert.equal(await page.getByRole('button',{name:/加入网关.*示例 LoRA/}).count(),0)
 await page.getByRole('button',{name:'查看版本 · 示例 LoRA'}).click();await page.getByText('LoRA v1',{exact:true}).waitFor()
 assert.equal(await page.getByRole('button',{name:/加入网关.*LoRA v1/}).count(),0)
 assert(calls.some(call=>call.id==='pixai'&&call.body?.kind==='versions'&&call.body.modelId==='3'))
 await page.getByRole('button',{name:'返回发现结果'}).click();await page.getByRole('button',{name:'视频模型',exact:true}).click()
 await page.getByText('网站或 CLI 快照，当前网关未接入',{exact:true}).waitFor()
 await capture(page,'upstream-video-fixture-sanitized.png')
 assert.equal(await page.getByRole('button',{name:'加入网关 · v3.2'}).count(),0)
 await page.getByRole('button',{name:'加入网关 · tbkv1.0'}).click()
 await page.waitForFunction(()=>document.querySelector('.gateway-model-catalog')?.textContent?.includes('tbkv1.0'))
 assert(calls.some(call=>call.id==='pixai'&&call.added==='tbkv1.0'&&call.capability==='videos'))
 await page.getByRole('button',{name:'返回上游列表'}).or(page.getByRole('link',{name:'返回上游列表'})).first().click();await cards.first().waitFor()
 const mobile=await browser.newPage({locale:'zh-CN',viewport:{width:320,height:700},isMobile:true,hasTouch:true});await login(mobile)
 await mobile.goto(origin+'/#/app/plugins/model-services/upstreams');await mobile.locator('.gateway-upstream-cards > .gateway-card').first().waitFor()
 const mobileCards=mobile.locator('.gateway-upstream-cards > .gateway-card')
 assert.equal(await mobileCards.first().locator('.gateway-card-actions').evaluate(node=>getComputedStyle(node).opacity),'1')
 assert.equal(await mobile.locator('.gateway-page').evaluate(node=>node.scrollWidth<=node.clientWidth),true)
 const mobileLink=mobileCards.first().getByRole('link',{name:/查看上游详情/})
 await mobileLink.dispatchEvent('pointerdown',{pointerType:'touch',clientX:80,clientY:160,bubbles:true})
 await mobile.waitForTimeout(600);await mobile.getByRole('button',{name:'编辑',exact:true}).waitFor()
 await mobileLink.dispatchEvent('pointerup',{pointerType:'touch',clientX:80,clientY:160,bubbles:true})
 await mobileLink.dispatchEvent('click',{bubbles:true});assert.equal(await mobile.getByRole('tab',{name:'模型'}).count(),0)
 await mobile.keyboard.press('Escape')
 await mobileCards.first().getByRole('link',{name:/查看上游详情/}).click();await mobile.getByRole('heading',{name:'发现模型'}).waitFor()
 assert.equal(await mobile.locator('.gateway-detail-scroll').evaluate(node=>node.scrollWidth<=node.clientWidth),true)
 await capture(mobile,'upstream-mobile-fixture-sanitized.png')
 assert.deepEqual(errors,[])
})
