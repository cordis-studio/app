import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomBytes } from 'node:crypto'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

const directory = await mkdtemp(join(tmpdir(), 'cordiss-nav-verify-'))
let app, browser, releaseAll = () => {}
try {
  const username = 'synthetic-user', password = randomBytes(24).toString('base64url')
  const store = openIdentityStore({databasePath:join(directory,'identity/identity.sqlite')})
  const account = await store.bootstrapAdministrator({username,password,permissions:administratorPermissions})
  const synthetic = await store.login({username,password})
  store.updateProfile(synthetic.principal,{bio:'synthetic-private-profile-marker'})
  store.updateProfileVisibility(synthetic.principal,{published:true})
  const privateAccount=await store.createSubject(synthetic.principal,{username:'synthetic-private-other',password,kind:'user',groupIds:[]})
  const privateLogin=await store.login({username:'synthetic-private-other',password})
  store.updateProfile(privateLogin.principal,{displayName:'synthetic-confidential-preview'})
  store.close()
  const webRoot=process.env.CORDISS_TEST_WEB_ROOT ? pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT)+sep) : undefined
  app = await startApplication({port:0,dataDirectory:directory},webRoot ? {webRoot} : undefined)
  const origin = `http://127.0.0.1:${app.address.port}`
  browser = await chromium.launch({headless:true,executablePath:process.env.CORDISS_CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'})
  const context = await browser.newContext({locale:'zh-CN',viewport:{width:1280,height:900}})
  let monitoredPage, mode='normal', notifyHeld, blockedExternal=0, meRequests=0, previewDenied=false
  const pendingHolds=[]
  releaseAll=()=>{for(const resolveHeld of pendingHolds.splice(0)) resolveHeld()}
  await context.route('**/*', async route => {
    const req=route.request(), url=new URL(req.url())
    if (url.origin!==origin) { blockedExternal++; return route.abort() }
    if (url.pathname===`/v1/plugins/identity/profiles/${privateAccount.id}` && previewDenied && req.frame().page()===monitoredPage) {
      return route.fulfill({status:404,contentType:'application/json',body:'{"error":"profile_not_found"}'})
    }
    if (url.pathname==='/v1/plugins/identity/me' && req.frame().page()===monitoredPage) {
      meRequests++
      if (mode==='hold') { notifyHeld?.(); await new Promise(resolve=>pendingHolds.push(resolve)) }
      else if (mode==='503') return route.fulfill({status:503,contentType:'application/json',body:'{"error":"unavailable"}'})
      else if (mode==='abort') return route.abort('failed')
      else if (mode==='rights-revoked') return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({principal:{id:account.id,kind:'user',credential:{kind:'session'},permissions:[],groupIds:[]}})})
      else if (mode==='api-key') return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({principal:{id:account.id,kind:'user',credential:{kind:'api-key'},permissions:[],groupIds:[]}})})
      else if (mode==='missing-credential') return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({principal:{id:account.id,kind:'user',permissions:[],groupIds:[]}})})
      else if (mode==='401' || mode==='403') return route.fulfill({status:Number(mode),contentType:'application/json',body:'{"error":"forbidden"}'})
    }
    return route.continue().catch(()=>{})
  })
  const page=await context.newPage(); monitoredPage=page
  const browserErrors=[]
  page.on('pageerror', error => browserErrors.push(error.message))
  await page.addInitScript(() => {window.__testDocumentId = Math.random().toString(36).slice(2)})
  const nav=page.locator('nav[aria-label="CordisS"]')
  async function login(target) {
    await target.getByLabel('用户名',{exact:true}).fill(username)
    await target.getByLabel('密码',{exact:true}).fill(password)
    await target.getByRole('button',{name:'登录',exact:true}).click()
    await target.locator('nav[aria-label="CordisS"]').waitFor()
  }
  await page.goto(origin,{waitUntil:'domcontentloaded'}); await login(page)
  // Install the bundled model plugin with a temporary test account.
  const install=await page.evaluate(async()=>{const response=await fetch('/v1/plugins/plugin-manager/install',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:'model-services'})}); return {status:response.status}})
  assert.equal(install.status,200)
  await page.reload({waitUntil:'domcontentloaded'})
  await nav.waitFor()
  await page.waitForTimeout(500)
  await nav.getByRole('button',{name:'更多',exact:true}).click()
  const model=page.getByRole('link',{name:'模型服务',exact:true})
  await page.waitForTimeout(1000)
  await model.waitFor({timeout:3000})
  const originalId=await page.evaluate(()=>window.__testDocumentId)
  await page.locator('.app-shell').evaluate(node=>{node.dataset.nasProbe='same-shell'})
  const checkShell=async label=>{assert.equal(await page.evaluate(()=>window.__testDocumentId),originalId,`${label} changed document`);assert.equal(await page.locator('.app-shell[data-nas-probe="same-shell"]').count(),1,`${label} remounted workspace`)}
  for (const [label,path] of [['模型服务','/app/plugins/model-services'],['文件','/app/plugins/storage'],['概览','/overview']]) {
    await (label === '模型服务' ? model : nav.getByRole('link',{name:label,exact:true}).last()).click()
    await page.waitForURL(url=>path==='/overview'?url.pathname===path:url.pathname.startsWith(path))
    await checkShell(label)
    assert.equal(await page.locator('main.sign-in-screen').count(),0)
  }
  // The visible icon remains a normal keyboard-operable link.
  const file=nav.getByRole('link',{name:'文件',exact:true}); await file.focus(); await page.keyboard.press('Enter')
  await page.waitForURL(url=>url.pathname.startsWith('/app/plugins/storage'))
  await checkShell('keyboard')
  assert.match(new URL(page.url()).pathname,/^\/app\/plugins\/storage/)
  const fileList=page.locator('#module-list a[href]')
  if (await fileList.count()) { const path=await fileList.last().getAttribute('href'); await fileList.last().click(); await page.waitForURL(url=>url.pathname===path); await checkShell('file-list') }
  await nav.getByRole('link',{name:'设置',exact:true}).click(); await page.waitForURL(url=>url.pathname==='/settings'); await checkShell('settings')
  const settingsList=page.locator('#module-list a[href^="/settings/"]')
  await settingsList.first().waitFor()
  assert.ok(await settingsList.count()>0,'settings list is visible')
  const settingsPath=await settingsList.last().getAttribute('href')
  await settingsList.last().click(); await page.waitForURL(url=>url.pathname===settingsPath); await checkShell('settings-list')
  await page.goBack(); await page.waitForURL(url=>url.pathname==='/settings'); await checkShell('back')
  await page.goForward(); await page.waitForURL(url=>url.pathname===settingsPath); await checkShell('forward')
  // A modifier must retain native new-tab behavior.
  const popupEvent=context.waitForEvent('page')
  await nav.getByRole('link',{name:'概览',exact:true}).last().click({modifiers:['Meta']})
  const popup=await popupEvent; await popup.waitForLoadState('domcontentloaded'); await popup.close()
  await checkShell('modifier')

  let held=new Promise(resolve=>{notifyHeld=resolve}); mode='hold'
  const reload=page.reload({waitUntil:'domcontentloaded'}); await held
  await page.locator('main.session-checking').waitFor()
  assert.equal(await page.locator('main.sign-in-screen').count(),0)
  assert.equal(await nav.count(),0)
  mode='normal'; releaseAll(); await reload; await nav.waitFor()

  for (const failure of ['503','abort']) {
    mode=failure
    const wait=failure==='503' ? page.waitForResponse(response=>new URL(response.url()).pathname==='/v1/plugins/identity/me'&&response.status()===503) :
      page.waitForEvent('requestfailed',request=>new URL(request.url()).pathname==='/v1/plugins/identity/me')
    await Promise.all([wait,page.evaluate(()=>window.dispatchEvent(new Event('focus')))])
    await page.waitForTimeout(80)
    assert.equal(await nav.count(),1,`${failure} discarded verified workspace`)
    assert.equal(await page.locator('main.sign-in-screen').count(),0)
    mode='normal'
    await Promise.all([page.waitForResponse(response=>new URL(response.url()).pathname==='/v1/plugins/identity/me'&&response.status()===200),page.evaluate(()=>window.dispatchEvent(new Event('focus')))])
  }
  for (const failure of ['401','403']) {
    mode=failure
    await page.evaluate(()=>window.dispatchEvent(new Event('focus')))
    await page.getByLabel('用户名',{exact:true}).waitFor()
    assert.equal(await nav.count(),0)
    mode='normal'; await page.evaluate(()=>window.dispatchEvent(new Event('focus'))); await nav.waitFor()
  }

  // A separate real tab reports a shared-cookie change: old content vanishes immediately.
  const other=await context.newPage(); await other.goto(origin,{waitUntil:'domcontentloaded'})
  await other.locator('nav[aria-label="CordisS"]').waitFor()
  held=new Promise(resolve=>{notifyHeld=resolve}); mode='hold'
  await other.evaluate(()=>{const channel=new BroadcastChannel('cordiss.session.changed.v1');channel.postMessage({changed:true});setTimeout(()=>channel.close(),100)})
  await held; await page.locator('main.session-checking').waitFor()
  assert.equal(await page.locator('main.sign-in-screen').count(),0); assert.equal(await nav.count(),0)
  mode='normal'; releaseAll(); await nav.waitFor()

  // The same ID with weaker or missing credential proof must discard owner-only profile state.
  const ownerProfile=await context.newPage()
  await ownerProfile.goto(`${origin}/profile/${account.id}`,{waitUntil:'domcontentloaded'})
  await ownerProfile.locator('.cordiss-identity__private-bio').waitFor()
  monitoredPage=ownerProfile
  for (const replacement of ['api-key','missing-credential']) {
    await ownerProfile.locator('main.cordiss-identity__public-profile').evaluate(node=>{node.dataset.ownerProbe='old'})
    mode=replacement
    await ownerProfile.evaluate(()=>window.dispatchEvent(new Event('focus')))
    await ownerProfile.locator('main.cordiss-identity__public-profile[data-owner-probe="old"]').waitFor({state:'detached'})
    await ownerProfile.locator('main.cordiss-identity__public-profile').waitFor()
    assert.equal(await ownerProfile.locator('.cordiss-identity__private-bio').count(),0)
    mode='normal'; await ownerProfile.evaluate(()=>window.dispatchEvent(new Event('focus')))
    await ownerProfile.locator('.cordiss-identity__private-bio').waitFor()
  }
  await ownerProfile.close()

  // A same-ID account losing permissions/groups must discard an unpublished admin preview.
  const privatePreview=await context.newPage()
  await privatePreview.goto(`${origin}/profile/${privateAccount.id}`,{waitUntil:'domcontentloaded'})
  await privatePreview.getByText('synthetic-confidential-preview',{exact:true}).waitFor()
  await privatePreview.locator('main.cordiss-identity__public-profile').evaluate(node=>{node.dataset.ownerProbe='old'})
  monitoredPage=privatePreview; previewDenied=true; mode='rights-revoked'
  await privatePreview.evaluate(()=>window.dispatchEvent(new Event('focus')))
  await privatePreview.locator('main.cordiss-identity__public-profile[data-owner-probe="old"]').waitFor({state:'detached'})
  await privatePreview.locator('main.cordiss-identity__public-profile').waitFor()
  assert.equal(await privatePreview.getByText('synthetic-confidential-preview',{exact:true}).count(),0)
  mode='normal'; previewDenied=false
  await privatePreview.evaluate(()=>window.dispatchEvent(new Event('focus')))
  await privatePreview.getByText('synthetic-confidential-preview',{exact:true}).waitFor()
  await privatePreview.close(); monitoredPage=page

  // Actual logout in the other tab must not restore the stale account.
  held=new Promise(resolve=>{notifyHeld=resolve}); mode='hold'
  const logout=await other.evaluate(async()=>{const response=await fetch('/v1/plugins/identity/logout',{method:'POST'});const channel=new BroadcastChannel('cordiss.session.changed.v1');channel.postMessage({changed:true});setTimeout(()=>channel.close(),100);return response.status})
  assert.equal(logout,200); await held; await page.locator('main.session-checking').waitFor(); assert.equal(await nav.count(),0)
  mode='normal'; releaseAll(); await page.getByLabel('用户名',{exact:true}).waitFor(); assert.equal(await nav.count(),0)
  await other.close()

  // Public profile is mounted without waiting for the independent session request.
  const guest=await browser.newContext({locale:'zh-CN'})
  let unblockGuest
  const guestHeld=new Promise(resolve=>{unblockGuest=resolve})
  await guest.route('**/*',async route=>{
    const url=new URL(route.request().url())
    if (url.origin!==origin) return route.abort()
    if (url.pathname==='/v1/plugins/identity/me') await guestHeld
    return route.continue().catch(()=>{})
  })
  const publicPage=await guest.newPage(); await publicPage.goto(`${origin}/profile/${account.id}`,{waitUntil:'domcontentloaded'})
  await publicPage.locator('main.cordiss-identity__public-profile').waitFor()
  assert.equal(await publicPage.locator('main.session-checking').count(),0)
  unblockGuest(); await guest.close()

  // Simulate display-mode because this isolated browser has no installed PWA.
  const standalone=await browser.newContext({locale:'zh-CN',viewport:{width:1280,height:900}})
  await standalone.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort())
  const pwa=await standalone.newPage()
  await pwa.addInitScript(()=>{
    const original=window.matchMedia.bind(window)
    window.matchMedia=query=>{
      const result=original(query)
      if (query==='(display-mode: standalone)') Object.defineProperty(result,'matches',{value:true})
      return result
    }
    window.__testDocumentId=Math.random().toString(36).slice(2)
  })
  await pwa.goto(origin,{waitUntil:'domcontentloaded'}); await login(pwa)
  const pwaId=await pwa.evaluate(()=>window.__testDocumentId)
  await pwa.locator('.app-shell').evaluate(node=>{node.dataset.nasProbe='same-shell'})
  const pwaNav=pwa.locator('nav[aria-label="CordisS"]')
  await pwaNav.getByRole('link',{name:'文件',exact:true}).click(); await pwa.waitForURL(url=>url.pathname.startsWith('/app/plugins/storage'))
  await pwaNav.getByRole('link',{name:'概览',exact:true}).last().click(); await pwa.waitForURL(url=>url.pathname==='/overview')
  await pwa.getByRole('button',{name:'后退',exact:true}).click(); await pwa.waitForURL(url=>url.pathname.startsWith('/app/plugins/storage'))
  await pwa.getByRole('button',{name:'前进',exact:true}).click(); await pwa.waitForURL(url=>url.pathname==='/overview')
  assert.equal(await pwa.evaluate(()=>window.__testDocumentId),pwaId)
  assert.equal(await pwa.locator('.app-shell[data-nas-probe="same-shell"]').count(),1)
  await standalone.close()

  const mobile=await browser.newContext({locale:'zh-CN',viewport:{width:390,height:844},isMobile:true,hasTouch:true})
  await mobile.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort())
  const touch=await mobile.newPage(); await touch.addInitScript(()=>{window.__testDocumentId=Math.random().toString(36).slice(2)})
  await touch.goto(origin,{waitUntil:'domcontentloaded'}); await login(touch)
  const mobileId=await touch.evaluate(()=>window.__testDocumentId)
  await touch.locator('.app-shell').evaluate(node=>{node.dataset.nasProbe='same-shell'})
  await touch.locator('nav[aria-label="CordisS"]').getByRole('link',{name:'文件',exact:true}).tap()
  await touch.waitForURL(url=>url.pathname.startsWith('/app/plugins/storage'))
  assert.equal(await touch.evaluate(()=>window.__testDocumentId),mobileId)
  assert.equal(await touch.locator('.app-shell[data-nas-probe="same-shell"]').count(),1)
  assert.deepEqual(browserErrors,[])
  assert.equal(blockedExternal,0)
  await mobile.close(); await context.close()
  console.log(JSON.stringify({standaloneSimulation:'same-document-same-shell-and-history',modelFileOverview:'same-document-same-shell', settingsAndLists:'same-document-same-shell',history:'same-document-same-shell', keyboard:'same-document',modifier:'new-tab',mobile:'same-document',
    reload:'checking-without-login-shell',crossTab:'old-identity-removed-while-checking',logout:'login-after-anonymous-confirmed',
    publicProfile:'independent-and-owner-state-cleared-on-credential-or-grant-change',network503:'workspace-preserved',auth401403:'login-after-denial',meRequests,blockedExternal}))
} finally {
  releaseAll()
  await browser?.close().catch(()=>{}); await app?.close().catch(()=>{}); await rm(directory,{recursive:true,force:true})
}
