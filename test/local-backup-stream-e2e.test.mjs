import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { openIdentityStore } from '../plugins/identity/src/index.js'
import { startApplication } from '../src/application.js'
import { administratorPermissions } from '../src/configuration.js'

test('real Host streams one large synthetic backup, previews it, restores atomically and enforces quota', { timeout: 180000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'stream-backup-e2e-'))
  await mkdir(join(directory, 'identity'), { recursive: true })
  const credentials = { username:'synthetic-backup', password:randomBytes(24).toString('base64url') + 'aA1!' }
  const identity = openIdentityStore({ databasePath: join(directory,'identity/identity.sqlite') })
  let actor
  try { actor = await identity.bootstrapAdministrator({ ...credentials, permissions: administratorPermissions }) } finally { identity.close() }
  let app
  t.after(async () => { try { await app?.close() } finally { await rm(directory, { recursive:true, force:true }) } })
  app = await startApplication({ port:0, bindHost:'127.0.0.1', dataDirectory:directory, pluginStore:[], hostFiles:[],
    quotas:{ defaultBytes: 256 * 1024 ** 2 } })
  const origin=`http://127.0.0.1:${app.address.port}`
  const login=await fetch(origin+'/v1/plugins/identity/login',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify(credentials)})
  assert.equal(login.status,200)
  const cookie=login.headers.get('set-cookie').split(';')[0]; await login.arrayBuffer()
  const headers={Cookie:cookie,Origin:origin}, files=`/v1/plugins/storage/user/${actor.id}`
  const post=(path,input)=>fetch(origin+path,{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify(input)})
  const get=path=>fetch(origin+path,{headers})
  const mkdirResponse=await post(files+'/entries',{name:'合成来源',parentId:null}); assert.equal(mkdirResponse.status,201)
  const source=await mkdirResponse.json()
  const size=80*1024**2+17, expected=createHash('sha256')
  async function* input() {
    for (let total=0;total<size;) {
      const chunk=randomBytes(Math.min(64*1024,size-total)); total+=chunk.length; expected.update(chunk); yield chunk
    }
  }
  const upload=await fetch(origin+files+'/files?'+new URLSearchParams({parentId:source.id,name:'样本.bin'}),{
    method:'POST',headers:{...headers,'Content-Type':'application/octet-stream','X-Upload-Size':String(size)},body:Readable.from(input()),duplex:'half' })
  assert.equal(upload.status,201,await upload.clone().text())
  const wanted=expected.digest('hex')
  async function settled(id) {
    for(let i=0;i<1800;i++) {
      const response=await get('/v1/plugins/tasks/status?id='+id); const value=await response.json()
      if (!['queued','running','cancelling'].includes(value.status)) return value
      await delay(100)
    }
    throw new Error('synthetic backup task timed out')
  }
  const begin=await post('/v1/actions/backups.create',{input:{parentId:source.id}}); assert.equal(begin.status,200)
  const backup=await settled((await begin.json()).result.taskId)
  assert.equal(backup.status,'succeeded',JSON.stringify(backup))
  assert.ok(backup.result.size>72*1024**2)
  const preview=await get('/v1/plugins/backups/archives/'+backup.result.archiveId+'/contents'); assert.equal(preview.status,200)
  const listed=(await preview.json()).entries; assert.equal(listed.length,1); assert.equal(listed[0].name,'样本.bin'); assert.equal(listed[0].size,size)
  const request=await post('/v1/actions/backups.restore',{input:{archiveId:backup.result.archiveId,destinationId:null,name:'合成恢复'}})
  assert.equal(request.status,200)
  const restored=await settled((await request.json()).result.taskId)
  assert.equal(restored.status,'succeeded',JSON.stringify(restored))
  const listing=await (await get(files+'/entries?'+new URLSearchParams({parentId:restored.result.folderId}))).json()
  assert.equal(listing.length,1); assert.equal(listing[0].size,size)
  const download=await get(files+'/entries/'+listing[0].id+'/content'); assert.equal(download.status,200)
  const actual=createHash('sha256'); let bytes=0
  for await(const chunk of download.body) { actual.update(chunk); bytes+=chunk.length }
  assert.equal(bytes,size); assert.equal(actual.digest('hex'),wanted)
  const blocked=await post('/v1/actions/backups.restore',{input:{archiveId:backup.result.archiveId,destinationId:null,name:'超额恢复'}})
  assert.equal(blocked.status,200)
  const denied=await settled((await blocked.json()).result.taskId)
  assert.equal(denied.status,'failed')
  const root=await (await get(files+'/entries')).json()
  assert.equal(root.some(entry=>entry.name==='超额恢复'),false)
})
