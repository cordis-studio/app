import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../../src/application.js'
import { administratorPermissions } from '../../src/configuration.js'

test('gateway and proxy toolbar searches support shared controls and the legacy fallback', {timeout:60000}, async t => {
 const directory=await mkdtemp(join(tmpdir(),'cordiss-toolbar-search-'))
 const credentials={username:'search-admin',password:randomBytes(24).toString('base64url')}
 const identity=openIdentityStore({databasePath:join(directory,'identity/identity.sqlite')})
 await identity.bootstrapAdministrator({...credentials,permissions:administratorPermissions});identity.close()
 const webRoot=process.env.CORDISS_TOOLBAR_TEST_WEB_ROOT ? pathToFileURL(resolve(process.env.CORDISS_TOOLBAR_TEST_WEB_ROOT)+'/') : undefined
 const app=await startApplication({port:0,dataDirectory:directory},webRoot ? {webRoot} : {})
 const executablePath=process.env.CORDISS_CHROME_PATH??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':undefined)
 const browser=await chromium.launch(executablePath?{executablePath}:{channel:'chrome'})
 t.after(async()=>{await browser.close();await app.close();await rm(directory,{recursive:true,force:true})})
 const origin=`http://127.0.0.1:${app.address.port}`
 const upstreams=[
  {id:'one',name:'alpha-upstream',provider:'openai-compatible',baseUrl:'https://alpha.example.invalid/v1',enabled:true,models:['alpha-model'],hasCredential:false},
  {id:'proxy',name:'beta-proxy',provider:'cli-proxy',baseUrl:'https://proxy.example.invalid/v1',enabled:true,models:[],hasCredential:false,hasManagementCredential:true},
 ]
 const accounts=[{userId:'alpha-user',enabled:true},{userId:'beta-user',enabled:true}]
 const keys=[{id:'one',name:'alpha-key',enabled:true,usedTokens:0},{id:'two',name:'beta-key',enabled:true,usedTokens:0}]
 const records=[{id:'one',model:'alpha-model',status:'completed'},{id:'two',model:'beta-model',status:'completed'}]
 async function routeFixtures(page){
  await page.route('**/v1/plugins/model-services/gateway/**',route=>{
   const url=new URL(route.request().url());const path=url.pathname.split('/gateway/')[1]
   let json
   if(path==='overview') json={available:true,canManage:true,managedAvailable:true,counts:{},usage:{}}
   else if(path==='upstreams') json={canManage:true,upstreams}
   else if(path==='accounts') json={accounts}
   else if(path==='keys') json={keys}
   else if(path==='usage') json={records}
   else if(path?.startsWith('management/')) json={status:200,result:{files:[{name:'alpha-proxy'},{name:'beta-proxy'}]}}
   else return route.continue()
   return route.fulfill({json})
  })
 }
 async function login(page){
  await routeFixtures(page);await page.goto(origin+'/#settings/plugins')
  await page.getByLabel('用户名',{exact:true}).fill(credentials.username)
  await page.getByLabel('密码',{exact:true}).fill(credentials.password)
  await page.getByRole('button',{name:'登录',exact:true}).click()
  await page.getByRole('button',{name:'登录',exact:true}).waitFor({state:'hidden'})
 }
 const cases=[
  {path:'upstreams',label:'搜索上游',query:'alpha-model',selector:'.gateway-cards > .gateway-card',match:'alpha-upstream'},
  {path:'accounts',label:'用户',query:'alpha-user',selector:'.gateway-cards > .gateway-card',match:'alpha-user'},
  {path:'keys',label:'搜索密钥',query:'alpha-key',selector:'.gateway-cards > .gateway-card',match:'alpha-key'},
  {path:'usage',label:'使用记录',query:'alpha-model',selector:'.gateway-table tbody tr',match:'alpha-model'},
  {path:'proxy-accounts',label:'搜索代理账号',query:'alpha-proxy',selector:'.gateway-cards > .gateway-card',match:'alpha-proxy'},
  {path:'proxy-runtime',label:'搜索操作',query:'上游请求',selector:'.gateway-operation-row',match:'上游请求'},
  {path:'proxy-operations',label:'搜索操作',query:'凭据验证',selector:'.gateway-operation-row',match:'凭据验证'},
 ]
 const pages=[];const errors=[]
 const desktop=await browser.newPage({locale:'zh-CN',viewport:{width:1280,height:850}});pages.push(desktop)
 desktop.on('pageerror',error=>errors.push(error.message));await login(desktop)
 const installed=await desktop.request.post(origin+'/v1/plugins/plugin-manager/install',{headers:{Origin:origin},data:{id:'model-services'}})
 assert.equal(installed.status(),200);await desktop.reload()
 const mobile=await browser.newPage({locale:'zh-CN',viewport:{width:390,height:844},isMobile:true,hasTouch:true});pages.push(mobile)
 mobile.on('pageerror',error=>errors.push(error.message));await login(mobile)
 for(const page of pages){
  for(const item of cases){
   await page.goto(origin+'/#/app/plugins/model-services/'+item.path)
   await page.locator('.gateway-page').waitFor()
   const trigger=page.getByRole('button',{name:item.label,exact:true})
   const search=page.getByRole('searchbox',{name:item.label,exact:true})
   await trigger.or(search).first().waitFor()
   const compact=await trigger.count()>0
   if(process.env.CORDISS_EXPECT_TOOLBAR==='1')assert.equal(compact,true,`${item.path} should use the shared toolbar control`)
   if(compact && page===desktop && item.path==='upstreams'){
    const header=page.getByRole('banner'), add=header.getByRole('button',{name:'添加上游'})
    await add.waitFor()
    const [headBox,searchBox,addBox,iconBox]=await Promise.all([header.boundingBox(),trigger.boundingBox(),add.boundingBox(),trigger.locator('svg').boundingBox()])
    assert.equal(searchBox.width,36);assert.equal(searchBox.height,36)
    assert.equal(addBox.width,36);assert.equal(addBox.height,36)
    assert.equal(iconBox.width,20);assert.equal(iconBox.height,20)
    const controls=await header.locator('.gateway-toolbar button[data-size="icon"]').all()
    const boxes=await Promise.all(controls.map(control=>control.boundingBox()))
    for(let index=1;index<boxes.length;index++)assert.equal(Math.round(boxes[index].x-boxes[index-1].x-boxes[index-1].width),4)
    assert.equal(Math.round(headBox.x+headBox.width-addBox.x-addBox.width),16)
   }
   if(compact){
    await trigger.click();await search.waitFor();assert.equal(await search.evaluate(node=>node===document.activeElement),true)
   } else await search.waitFor()
   await search.fill(item.query)
   const matches=page.locator(item.selector).filter({hasText:item.match})
   await matches.first().waitFor();assert.equal(await page.locator(item.selector).count(),1,`${item.path} filters its results`)
   if(compact){
    await page.keyboard.press('Enter');await search.waitFor({state:'hidden'})
    assert.equal(await trigger.getAttribute('data-filter-active'),'true')
    await trigger.click();assert.equal(await search.inputValue(),item.query)
    await page.getByRole('button',{name:'清除搜索',exact:true}).click();assert.equal(await search.inputValue(),'')
    await page.keyboard.press('Escape');await search.waitFor({state:'hidden'});await page.waitForTimeout(150)
    assert.equal(await trigger.evaluate(node=>node===document.activeElement),true)
   } else await search.fill('')
  }
 }
 assert.deepEqual(errors,[])
})
