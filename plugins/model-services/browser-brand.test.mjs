import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../../src/application.js'
import { administratorPermissions } from '../../src/configuration.js'

test('official marks are local, readable and restricted to verified upstream identities', { timeout: 45000 }, async t => {
  const directory=await mkdtemp(join(tmpdir(),'cordiss-model-brand-'))
  const credentials={username:'brand-admin',password:randomBytes(24).toString('base64url')}
  const identity=openIdentityStore({databasePath:join(directory,'identity/identity.sqlite')})
  await identity.bootstrapAdministrator({...credentials,permissions:administratorPermissions});identity.close()
  const app=await startApplication({port:0,dataDirectory:directory})
  const executablePath=process.env.CORDISS_CHROME_PATH ?? (process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':undefined)
  const browser=await chromium.launch(executablePath?{executablePath}:{channel:'chrome'})
  t.after(async()=>{await browser.close();await app.close();await rm(directory,{recursive:true,force:true})})
  const page=await browser.newPage({locale:'zh-CN',viewport:{width:1280,height:850}})
  const origin=`http://127.0.0.1:${app.address.port}`
  const source=(id,name,provider,baseUrl)=>({id,name,provider,baseUrl,enabled:true,hasCredential:true,models:['fixture'],capabilities:['chat']})
  const upstreams=[
    source('openai','OpenAI 官方','openai-compatible','https://api.openai.com/v1/'),
    source('fish','Fish 官方','fish-audio','https://api.fish.audio/v1/'),
    source('pixai','PixAI 官方','pixai','https://api.pixai.art/v2/'),
    source('anthropic','Anthropic 官方','anthropic','https://api.anthropic.com/v1/'),
    source('gemini','Gemini 官方','gemini','https://generativelanguage.googleapis.com/v1beta/'),
    source('proxy','OpenAI 代理','cli-proxy','http://127.0.0.1:8317/v1/'),
    source('fake','OpenAI 自定义','openai-compatible','https://api.openai.com.attacker.invalid/v1/'),
  ]
  await page.route('**/v1/plugins/model-services/gateway/overview',route=>route.fulfill({json:{available:true,canManage:true,managedAvailable:true,counts:{},usage:{}}}))
  await page.route('**/v1/plugins/model-services/gateway/upstreams',route=>route.fulfill({json:{canManage:true,upstreams}}))
  await page.goto(origin+'/#settings/plugins')
  await page.getByLabel('用户名',{exact:true}).fill(credentials.username)
  await page.getByLabel('密码',{exact:true}).fill(credentials.password)
  await page.getByRole('button',{name:'登录',exact:true}).click()
  await page.getByRole('button',{name:'登录',exact:true}).waitFor({state:'hidden'})
  const installed=await page.request.post(origin+'/v1/plugins/plugin-manager/install',{headers:{Origin:origin},data:{id:'model-services'}})
  assert.equal(installed.status(),200)
  await page.reload()
  await page.goto(origin+'/#/app/plugins/model-services/upstreams')
  await page.getByText('OpenAI 官方',{exact:true}).waitFor()
  for(const [name,brand] of [['OpenAI 官方','openai'],['Fish 官方','fish-audio'],['PixAI 官方','pixai'],['Anthropic 官方','anthropic'],['Gemini 官方','gemini']]){
    const card=page.locator('.gateway-card').filter({hasText:name})
    const mark=card.locator(`[data-provider-brand="${brand}"]`)
    await mark.waitFor()
    const image=mark.locator('img')
    await image.evaluate(element=>element.decode())
    assert.equal(await image.evaluate(element=>element.currentSrc.startsWith('data:')&&element.naturalWidth>0),true)
  }
  for(const name of ['OpenAI 代理','OpenAI 自定义']){
    const card=page.locator('.gateway-card').filter({hasText:name})
    assert.equal(await card.locator('[data-provider-brand]').count(),0)
    assert.equal(await card.locator('.gateway-item-icon > svg').count(),1)
  }
  await page.screenshot({path:join(process.cwd(),'work/provider-marks-desktop.png')})
  for(const viewport of [{width:1280,height:850},{width:320,height:640}]){
    await page.setViewportSize(viewport);await page.waitForTimeout(300)
    const geometry=await page.locator('.gateway-card').evaluateAll(elements=>elements.map(element=>({
      overflow:element.scrollWidth>element.clientWidth,box:element.getBoundingClientRect().toJSON(),
    })))
    assert(geometry.every(item=>!item.overflow&&item.box.x>=-1&&item.box.x+item.box.width<=viewport.width+1))
  }
})
