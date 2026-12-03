import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { createServer, request as httpRequest } from 'node:http'
import { mkdtemp, readFile, realpath, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { administratorPermissions } from '../src/configuration.js'
import { startApplication } from '../src/application.js'
import { createVaultClient } from '../plugins/private-vault/client.js'

const run = promisify(execFile)
const launcher = new URL('../clients/vault-upload/tests/launch_fixture.py', import.meta.url).pathname
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

test('signed Mac CLI, secure sheets and encrypted vault preserve upload-only expiry and scope', {
  skip: process.platform !== 'darwin', timeout: 150000,
}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'cordiss-drop-test-')))
  const nonce = randomBytes(16).toString('hex'), user = 'fixture-upload-owner'
  const accountPassword = randomBytes(22).toString('hex'), vaultPassword = randomBytes(22).toString('hex')
  const peerPassword = randomBytes(22).toString('hex')
  const exe = join(root,'Fixture.app/Contents/MacOS/CordisSVaultUpload'), dataDirectory = join(root, 'data')
  let app, layer, hold, staged, stageCount = 0
  const proxy = createServer(async (req, res) => {
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = Buffer.concat(chunks)
      assert.ok(!body.includes(vaultPassword) && !body.includes(peerPassword), 'the vault password must never reach the NAS')
      if (req.url.endsWith('/objects')) {
        const op = JSON.parse(body).op
        if (op === 'stage') { stageCount++; staged?.resolve(); if (hold) await hold.promise }
      }
      const headers = { ...req.headers }; delete headers.connection
      const out = httpRequest({hostname:'127.0.0.1',port:app.address.port,path:req.url,method:req.method,headers},
        response => { res.writeHead(response.statusCode,response.headers); response.pipe(res) })
      out.on('error', () => res.destroy()); out.end(body)
    } catch { res.destroy() }
  })
  await new Promise(resolve => proxy.listen(0,'127.0.0.1',resolve))
  const origin = 'http://127.0.0.1:' + proxy.address().port
  await writeFile(join(root,'fixture.json'),JSON.stringify({dir:root,nonce,origin,user,accountPassword,vaultPassword,peerPassword}),{mode:0o600})
  await writeFile(join(root,'prompts'),'')
  const choice = value => writeFile(join(root,'choice'),value)
  const prompts = async () => (await readFile(join(root,'prompts'),'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse)
  t.after(async () => {
    hold?.resolve(); layer?.lock()
    await run('python3',[launcher,'stop',root]).catch(()=>{})
    proxy.closeAllConnections(); await new Promise(resolve=>proxy.close(resolve))
    await app?.close(); await rm(root,{recursive:true,force:true})
  })
  const identity = openIdentityStore({databasePath:join(dataDirectory,'identity/identity.sqlite')})
  try { await identity.bootstrapAdministrator({username:user,password:accountPassword,permissions:administratorPermissions}) } finally { identity.close() }
  app = await startApplication({port:0,bindHost:'127.0.0.1',origin,dataDirectory,pluginStore:[],plugins:[]})
  const login = await fetch(origin+'/v1/plugins/identity/login',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
    body:JSON.stringify({username:user,password:accountPassword})})
  assert.equal(login.status,200)
  const cookie=login.headers.get('set-cookie').split(';')[0],owner=(await login.json()).principal.id
  const client=createVaultClient({async request(input,{signal}) {
    const r=await fetch(origin+'/v1/plugins/private-vault/objects',{method:'POST',headers:{Cookie:cookie,Origin:origin,'Content-Type':'application/json'},
      body:JSON.stringify({...input,expectedPrincipalId:owner}),signal});assert.equal(r.status,200);return r.json()
  }})
  layer=(await client.createOuter(vaultPassword)).layer
  const folder=(await layer.mkdir('收件箱',null)).id
  await layer.mkdir('其他',null)
  const peer=(await layer.createNext(peerPassword)).layer
  const peerFolder=(await peer.mkdir('收件箱',null)).id
  await run('python3',[launcher,'start',root],{timeout:90000})
  const cli=async (...args)=>{
    try {
      const {stdout,stderr}=await run(exe,args,{timeout:35000})
      for(const line of stderr.trim().split('\n').filter(Boolean)) assert.deepEqual(JSON.parse(line),{event:'approval_required'})
      return JSON.parse(stdout)
    } catch(e) {
      if(e.killed||!e.stderr?.startsWith('{'))throw Error('fixture CLI failed: '+(e.killed?'timeout':e.code))
      const lines=e.stderr.trim().split('\n')
      for(const line of lines.slice(0,-1)) assert.deepEqual(JSON.parse(line),{event:'approval_required'})
      return JSON.parse(lines.at(-1))
    }
  }
  assert.deepEqual(await cli('health'),{ready:true,origin,protocol:2})
  const src=join(root,'试验 #1.bin'), contents=randomBytes(2*1024**2+17);await writeFile(src,contents)
  const next=join(root,'第二份.bin');await writeFile(next,'fixture second')
  const another=join(root,'第三份.bin');await writeFile(another,'fixture third')
  const put=(file,session,...extra)=>cli('put',file,'--folder','/收件箱','--session',session,...extra)
  // Actual dialog: explicit lifetime, cancellation and incorrect password.
  await choice('wrong');assert.equal((await put(src,'A','--ttl','73s')).error,'credentials')
  assert.equal((await prompts()).at(-1).preset,'73s')
  await choice('cancel');assert.equal((await put(src,'A')).error,'cancelled')
  assert.equal((await prompts()).at(-1).preset,'30m')
  const large=join(root,'large.sparse');await writeFile(large,'');await truncate(large,3*1024**3)
  assert.equal((await put(large,'A')).error,'cancelled');assert.ok(parseInt((await prompts()).at(-1).preset)>30)
  assert.equal((await layer.list(folder)).length,0)
  // Owner changes the suggested 30 minutes to two seconds in the sheet.
  await choice('ttl:2s');hold=Promise.withResolvers();staged=Promise.withResolvers()
  const first=put(src,'A')
  await Promise.race([staged.promise,first.then(r=>{throw Error('upload did not reach first encrypted stage: '+JSON.stringify(r))}),wait(12000).then(()=>{throw Error('no encrypted stage')})])
  const baseline=(await prompts()).length
  await wait(2500);await choice('cancel')
  assert.equal((await put(next,'A')).error,'cancelled','an expired token cannot start a second file')
  assert.equal((await prompts()).length,baseline+1)
  hold.resolve();hold=null
  const receipt=await first
  assert.equal(receipt.uploaded,true);assert.equal(receipt.bytes,contents.length)
  const [stored]=await layer.list(folder)
  assert.equal(stored.name,'试验 #1.bin')
  assert.deepEqual(Buffer.from(await new Response(await layer.download(stored.id)).arrayBuffer()),contents)
  await choice('allow')
  assert.equal((await put(next,'A','--ttl','5m')).uploaded,true)
  const validCount=(await prompts()).length
  const shorter=await put(another,'A','--ttl','37s')
  assert.equal(shorter.uploaded,true)
  assert.ok(shorter.expires*1000<=Date.now()+37_000)
  assert.equal((await put(another,'A')).error,'duplicate')
  assert.equal((await prompts()).length,validCount,'an unexpired grant is reused')
  // Different requesting conversation and destination never inherit that grant.
  await choice('cancel')
  assert.equal((await put(another,'A','--ttl','6m')).error,'cancelled','an explicit extension needs a new approval')
  assert.equal((await prompts()).at(-1).preset,'6m')
  assert.equal((await put(src,'B')).error,'cancelled')
  assert.equal((await cli('put',src,'--folder','/其他','--session','A')).error,'cancelled')
  assert.equal((await cli('revoke','--session','A','--folder','/收件箱')).revoked,true)
  assert.equal((await put(src,'A')).error,'cancelled')
  // An explicit revocation during staging stops the transaction, unlike TTL expiry.
  await choice('allow')
  const pending=join(root,'cancelled.bin');await writeFile(pending,contents)
  hold=Promise.withResolvers();staged=Promise.withResolvers()
  const cancelled=put(pending,'A','--ttl','3m')
  await Promise.race([staged.promise,cancelled.then(r=>{throw Error('revocation fixture ended before stage: '+JSON.stringify(r))})])
  assert.equal((await cli('revoke','--session','A','--folder','/收件箱')).revoked,true)
  hold.resolve();hold=null
  assert.ok((await cancelled).error)
  for (const op of ['list','read','download','delete','replace']) assert.equal((await cli(op)).error,'usage')
  assert.deepEqual((await layer.list(folder)).map(f=>f.name).sort(),['试验 #1.bin','第二份.bin','第三份.bin'].sort())
  // Same client, folder and filename. Only the password in the owner's
  // new sheet changes the destination, including when a valid ticket exists.
  await choice('allow')
  assert.equal((await put(src,'A')).error,'duplicate')
  const beforeSwitch=(await prompts()).length
  await choice('peer')
  const selected=await put(src,'A','--choose-space')
  assert.equal(selected.uploaded,true)
  assert.equal((await prompts()).length,beforeSwitch+1)
  const [peerFile]=await peer.list(peerFolder)
  assert.notEqual(peerFile.id,stored.id)
  assert.deepEqual(Buffer.from(await new Response(await peer.download(peerFile.id)).arrayBuffer()),contents)
  await choice('wrong')
  assert.equal((await put(next,'A','--choose-space')).error,'credentials')
  assert.equal((await peer.list(peerFolder)).length,1)
  assert.equal((await layer.list(folder)).length,3)
  // Changing space leaves the admitted file bound to its first space.
  const drain=join(root,'正在传.bin'), subsequent=join(root,'切换后.bin')
  await writeFile(drain,randomBytes(1024**2+1));await writeFile(subsequent,'peer only')
  await choice('allow');hold=Promise.withResolvers();staged=Promise.withResolvers()
  const original=put(drain,'A','--choose-space')
  await Promise.race([staged.promise,original.then(()=>{throw Error('original file did not reach stage')})])
  const before=(await prompts()).length
  await choice('peer')
  const switched=put(subsequent,'A','--choose-space')
  for(let i=0;i<100 && (await prompts()).length===before;i++) await wait(50)
  assert.ok((await prompts()).length>before)
  hold.resolve();hold=null
  assert.equal((await original).uploaded,true)
  assert.equal((await switched).uploaded,true)
  assert.deepEqual((await peer.list(peerFolder)).map(e=>e.name).sort(),['试验 #1.bin','切换后.bin'].sort())
  assert.ok((await layer.list(folder)).some(e=>e.name==='正在传.bin'))
  assert.ok(!(await layer.list(folder)).some(e=>e.name==='切换后.bin'))
  assert.ok(stageCount>=6)
  assert.ok((await prompts()).every(p=>p.secure))
})
