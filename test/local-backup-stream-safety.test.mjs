import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, PassThrough } from 'node:stream'
import { text } from 'node:stream/consumers'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { createStorageService } from '../packages/storage/src/storage.js'
import { createArchive, readArchiveContents, readArchiveTree } from '../plugins/backups/archive.js'

const oldArchive = Buffer.from('H4sIAAAAAAAAE8tJTU9MrtQrqShhoBkwAAIzAwMwbYBJg2QZDE0NjUyNjU1MwOLm5uZGDAoGtHMSApQWlyQWAa2kh12DEOSA43+gXTEKRsEoGAWjgN4AAF+9YZIACAAA','base64')
const oldUnicode = Buffer.from('H4sIAAAAAAAAEwtIrPBITUxJLSrWT80rKarUNWSgOjAAAjMDAzBtgEkbGBgZMBiaGhqZGhubmIDEDQ2Njc0ZFCqo7xRMUFpcklgEdAo97BqEwNBMoSCxJMP2+ex1T/dO1ecaaPeMAvoCmmV6JADK4ub48r8BWv43MDcyAOZ/U5q6CgpGeP4PQC//jahvB8Hy39gIo/w3MR4t/+kBjFDL/xfrtzyb0adXUlEyWhOMCECzTI8ECOZ/AzOM8t/QgEGBLnlyhOf/nNT0xOTKgXbFKBgFo2AUjAJ6AwBe9YHgABIAAA==','base64')
const actor = {id:'synthetic',kind:'user',permissions:['storage:read','storage:write','storage:quota']}, namespace='user:synthetic'
async function storageFixture(t) {
 const directory=await mkdtemp(join(tmpdir(),'backup-safe-'))
 const storage=await createStorageService({directory,quotas:{defaultBytes:1024}})
 t.after(async()=>{try{await storage.close()}finally{await rm(directory,{recursive:true,force:true})}})
 return storage
}

test('legacy archive is readable and malformed gzip cannot publish a partial restore', async t=>{
 const storage=await storageFixture(t), signal=new AbortController().signal
 const preview=await readArchiveContents(Readable.from([oldArchive]),signal,async()=>true)
 assert.equal(preview.length,1); assert.equal(preview[0].name,'legacy.txt'); assert.equal(preview[0].size,6)
 const restored=await storage.writeTreeStream(actor,namespace,{name:'legacy',items:readArchiveTree(Readable.from([oldArchive]),signal,async()=>true),signal,refreshPrincipal:async()=>actor})
 const [entry]=await storage.list(actor,namespace,{parentId:restored.id})
 assert.equal(await text((await storage.read(actor,namespace,entry.id)).stream),'legacy')
 const unicode=await readArchiveContents(Readable.from([oldUnicode]),signal,async()=>true)
 assert.equal(unicode.length,2); assert.equal(unicode[0].name,'目录'); assert.equal(unicode[1].name,'说明.txt'); assert.equal(unicode[1].parentId,0)
 const damaged=Buffer.from(oldArchive); damaged[damaged.length-8]^=1
 await assert.rejects(storage.writeTreeStream(actor,namespace,{name:'damaged',items:readArchiveTree(Readable.from([damaged]),signal,async()=>true),signal,refreshPrincipal:async()=>actor}),{code:'backup_invalid_archive'})
 assert.equal((await storage.list(actor,namespace)).some(item=>item.name==='damaged'),false)
 assert.equal((await storage.quota(actor,namespace)).reservedBytes,0)
})

test('stream tree drops staged files when authorization is revoked or cancellation occurs', async t=>{
 const storage=await storageFixture(t)
 async function* items(body) { yield {path:['item'],kind:'file',size:3,body} }
 let checks=0
 await assert.rejects(storage.writeTreeStream(actor,namespace,{name:'revoked',items:items(Readable.from(['abc'])),refreshPrincipal:async()=>++checks===1?actor:null}),{code:'unauthenticated'})
 const controller=new AbortController(), stalled=new PassThrough()
 const pending=assert.rejects(storage.writeTreeStream(actor,namespace,{name:'cancelled',items:items(stalled),signal:controller.signal,refreshPrincipal:async()=>actor}),{code:'aborted'})
 stalled.write('a'); await delay(40); controller.abort(); await pending
 assert.deepEqual(await storage.list(actor,namespace),[])
 assert.equal((await storage.quota(actor,namespace)).reservedBytes,0)
})

test('file size beyond ustar octal field uses readable PAX size metadata without allocating the file', {timeout:5000}, async()=>{
 const controller=new AbortController(), signal=controller.signal, size=0o77777777777+1
 const entry={id:'synthetic',name:'giant',kind:'file',size,updatedAt:'2026-01-01T00:00:00.000Z'}
 const waitForAbort=()=>new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}))
 const body=createArchive({entries:[{entry,path:'giant'}],signal,reportProgress:async()=>{},authorize:async()=>true,
   read:async()=>({entry,stream:Readable.from((async function*(){yield randomBytes(65536);await waitForAbort()})())})})
 const iterator=readArchiveTree(body,signal,async()=>true)[Symbol.asyncIterator]()
 try {
  const item=await iterator.next()
  assert.equal(item.done,false); assert.equal(item.value.kind,'file'); assert.equal(item.value.size,size)
 } finally { controller.abort(); await iterator.return().catch(()=>{}); body.destroy() }
})
