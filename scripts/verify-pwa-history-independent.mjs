import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { administratorPermissions } from '../src/configuration.js'
import { startApplication } from '../src/application.js'

const directory=await mkdtemp(join(tmpdir(),'cordiss-pwa-history-'))
let app,browser
try {
  const username='synthetic-history-user',password=randomBytes(24).toString('base64url')
  const store=openIdentityStore({databasePath:join(directory,'identity/identity.sqlite')})
  await store.bootstrapAdministrator({username,password,permissions:administratorPermissions});store.close()
  const webRoot=process.env.CORDISS_TEST_WEB_ROOT?pathToFileURL(resolve(process.env.CORDISS_TEST_WEB_ROOT)+sep):undefined
  app=await startApplication({port:0,dataDirectory:directory,pluginStore:[]},webRoot?{webRoot}:undefined)
  const origin=`http://127.0.0.1:${app.address.port}`
  browser=await chromium.launch({headless:true,executablePath:process.env.CORDISS_CHROME_PATH??'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'})
  const errors=[]
  async function openPage({standalone=false,width=1280,height=900,mobile=false}={}) {
    const context=await browser.newContext({locale:'zh-CN',viewport:{width,height},isMobile:mobile,hasTouch:mobile})
    await context.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort())
    if(standalone) await context.addInitScript(()=>Object.defineProperty(navigator,'standalone',{value:true}))
    await context.addInitScript(()=>{window.__documentId=Math.random().toString(36).slice(2)})
    const page=await context.newPage();page.setDefaultTimeout(5000)
    page.on('pageerror',error=>errors.push(error.message))
    page.on('console',message=>{if(message.text().includes('Blocked aria-hidden'))errors.push(message.text())})
    await page.goto(origin,{waitUntil:'domcontentloaded'})
    await page.getByLabel('用户名',{exact:true}).fill(username)
    await page.getByLabel('密码',{exact:true}).fill(password)
    await page.getByRole('button',{name:'登录',exact:true}).click()
    await page.locator('nav[aria-label="CordisS"]').waitFor()
    return {context,page,nav:page.locator('nav[aria-label="CordisS"]')}
  }
  async function geometry(scope, mobile=false) {
    const back=scope.getByRole('button',{name:'后退',exact:true}),forward=scope.getByRole('button',{name:'前进',exact:true})
    const collapse=scope.getByRole('button',{name:'收起列表',exact:true})
    const [b,f,c]=await Promise.all([back.boundingBox(),forward.boundingBox(),collapse.boundingBox()])
    assert.ok(b&&f&&c, 'history and collapse controls must be visible')
    assert.ok(b.x+b.width<=f.x+1 && f.x+f.width<=c.x+1,'history controls must precede collapse')
    for(const box of [b,f,c]) assert.ok(box.width>=(mobile?44:36)&&box.height>=(mobile?44:36),'touch target too small')
    return {b,f,c}
  }
  const desktop=await openPage({standalone:true})
  const {page,nav}=desktop
  const id=await page.evaluate(()=>window.__documentId)
  await page.locator('.app-shell').evaluate(el=>{el.dataset.historyProbe='stable'})
  const checkIdentity=async()=>{assert.equal(await page.evaluate(()=>window.__documentId),id);assert.equal(await page.locator('.app-shell[data-history-probe="stable"]').count(),1)}
  assert.equal(await page.locator('.app-header').getByRole('button',{name:'前进',exact:true}).count(),1,'no-list route uses header')
  await nav.getByRole('link',{name:'文件',exact:true}).click()
  await page.waitForURL(url=>url.pathname.startsWith('/app/plugins/storage'))
  const list=page.locator('#module-list');await list.waitFor()
  const heading=list.locator('.list-heading');await geometry(heading)
  assert.equal(await page.getByRole('button',{name:'后退',exact:true}).count(),1)
  assert.equal(await page.getByRole('button',{name:'前进',exact:true}).count(),1)
  await heading.getByRole('button',{name:'后退',exact:true}).click();await page.waitForURL(url=>url.pathname==='/overview');await checkIdentity()
  const header=page.locator('.app-header');await header.getByRole('button',{name:'前进',exact:true}).click()
  await page.waitForURL(url=>url.pathname.startsWith('/app/plugins/storage'));await list.waitFor();await checkIdentity()
  const resize=page.getByRole('separator',{name:'调整列表宽度'});await resize.focus();await page.keyboard.press('Home')
  await page.waitForFunction(() => Math.abs(document.querySelector('#module-list').getBoundingClientRect().width - 176) < 1)
  const narrow=await heading.evaluate(el=>{
    const heading=el.getBoundingClientRect(), content=el.querySelector('.page-heading')?.getBoundingClientRect()
    const controls=[...el.querySelectorAll('button')].map(node=>node.getBoundingClientRect())
    const aside=el.closest('aside').getBoundingClientRect()
    const title=el.querySelector('.page-heading :is(h1,h2)'), titleBox=title.getBoundingClientRect()
    const range=document.createRange();range.setStart(title.firstChild,0);range.setEnd(title.firstChild,1)
    const first=range.getBoundingClientRect()
    return {client:el.clientWidth,scroll:el.scrollWidth,asideWidth:aside.width, asideRight:aside.right, requested:document.querySelector('.app-shell').style.getPropertyValue('--list-width'),
      visibleFirstCharacter:Math.max(0,Math.min(first.right,titleBox.right)-Math.max(first.left,titleBox.left)),
      heading:{x:heading.x,right:heading.right},content:content&&{x:content.x,right:content.right,top:content.top,bottom:content.bottom},
      controls:controls.map(r=>({x:r.x,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height}))}
  })
  assert.ok(narrow.scroll<=narrow.client,`narrow list heading overflow: ${JSON.stringify(narrow)}`)
  assert.ok(Math.abs(narrow.asideWidth - 176) < 1, `the smallest sidebar width must actually be reached: ${JSON.stringify(narrow)}`)
  assert.ok(narrow.heading.right <= narrow.asideRight + 1 && narrow.controls.at(-1).right <= narrow.asideRight + 1,
    `heading or controls exceed the list boundary: ${JSON.stringify(narrow)}`)
  assert.ok(narrow.content.bottom <= narrow.controls[0].top + 1 || narrow.content.right <= narrow.controls[0].x + 1,
    `title overlaps the history controls: ${JSON.stringify(narrow)}`)
  assert.ok(narrow.visibleFirstCharacter >= 12, `the first title character must actually be visible: ${JSON.stringify(narrow)}`)
  const fullTitle=heading.locator('.page-heading :is(h1,h2)')
  assert.equal(await fullTitle.getAttribute('title'), await fullTitle.innerText(), 'Truncated heading retains its complete accessible name')
  await geometry(heading)
  const collapse=heading.getByRole('button',{name:'收起列表',exact:true});await collapse.focus();await page.keyboard.press('Enter')
  const expand=header.getByRole('button',{name:'展开列表',exact:true});await expand.waitFor();assert.equal(await expand.getAttribute('aria-expanded'),'false')
  await page.waitForFunction(()=>document.activeElement?.getAttribute('aria-label')==='展开列表')
  assert.equal(await header.getByRole('button',{name:'后退',exact:true}).count(),1)
  assert.equal(await header.locator('.app-history').evaluate(el=>getComputedStyle(el,'::after').content), '""', 'Collapsed header retains the divider')
  await expand.click();await list.waitFor();await checkIdentity()
  await page.goto(origin+'/inbox/compose')
  const composeBack=header.getByRole('button',{name:'后退',exact:true})
  await composeBack.waitFor()
  assert.equal(await composeBack.isEnabled(),true,'Compose has its special return even with no browser history')
  assert.equal(await page.getByRole('button',{name:'后退',exact:true}).count(),1,'Compose does not duplicate back')
  await composeBack.click();await page.waitForURL(url=>url.pathname==='/inbox')
  await desktop.context.close()

  for (const width of [320,390]) {
    const mobile=await openPage({standalone:true,width,height:760,mobile:true})
    await mobile.nav.getByRole('link',{name:'文件',exact:true}).tap();await mobile.page.waitForURL(url=>url.pathname.startsWith('/app/plugins/storage'))
    const mHeader=mobile.page.locator('.app-header');await mHeader.getByRole('button',{name:'展开列表',exact:true}).tap()
    const mList=mobile.page.locator('#module-list');await mList.waitFor();assert.equal(await mHeader.getAttribute('inert'),'')
    await geometry(mList.locator('.list-heading'),true)
    const mobileHeading=await mList.locator('.list-heading').evaluate(el=>({height:el.getBoundingClientRect().height,
      toolbar:Number.parseFloat(getComputedStyle(document.querySelector('.app-shell')).getPropertyValue('--toolbar-height'))}))
    assert.ok(Math.abs(mobileHeading.height-(mobileHeading.toolbar+1))<=1, `Mobile heading retains single-row height: ${JSON.stringify(mobileHeading)}`)
    const historyBack=mList.getByRole('button',{name:'后退',exact:true})
    await historyBack.focus();await mobile.page.keyboard.press('Enter')
    await mobile.page.waitForURL(url=>url.pathname==='/overview')
    await mList.waitFor({state:'hidden'})
    await mobile.page.waitForFunction(()=>document.activeElement?.getAttribute('aria-label')==='前进')
    assert.equal(await mHeader.getAttribute('inert'),null)
    await mHeader.getByRole('button',{name:'前进',exact:true}).click()
    await mobile.page.waitForURL(url=>url.pathname.startsWith('/app/plugins/storage'))
    await mHeader.getByRole('button',{name:'展开列表',exact:true}).tap()
    await mList.getByRole('button',{name:'收起列表',exact:true}).focus();await mobile.page.keyboard.press('Escape')
    await mobile.page.getByRole('button',{name:'展开列表',exact:true}).waitFor()
    await mobile.page.waitForFunction(()=>document.activeElement?.getAttribute('aria-label')==='展开列表')
    assert.equal(await mobile.page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true)
    await mobile.context.close()
  }

  const normal=await openPage()
  assert.equal(await normal.page.getByRole('button',{name:'前进',exact:true}).count(),0)
  await normal.nav.getByRole('link',{name:'文件',exact:true}).click();await normal.page.waitForURL(url=>url.pathname.startsWith('/app/plugins/storage'))
  assert.equal(await normal.page.getByRole('button',{name:'前进',exact:true}).count(),0)
  await normal.page.goto(origin+'/inbox/compose')
  const normalBack=normal.page.locator('.app-header').getByRole('button',{name:'后退',exact:true})
  await normalBack.waitFor()
  assert.equal(await normal.page.getByRole('button',{name:'后退',exact:true}).count(),1)
  assert.equal(await normal.page.getByRole('button',{name:'前进',exact:true}).count(),0)
  await normalBack.click();await normal.page.waitForURL(url=>url.pathname==='/inbox')
  await normal.context.close()
  assert.deepEqual(errors,[])
  console.log(JSON.stringify({desktop:'list-header-history-and-collapse',collapsed:'header-and-focus',noList:'header',mobile:'inert-header-and-focus',browser:'no-extra-history',minWidth:narrow}))
} finally {await browser?.close().catch(()=>{});await app?.close().catch(()=>{});await rm(directory,{recursive:true,force:true})}
