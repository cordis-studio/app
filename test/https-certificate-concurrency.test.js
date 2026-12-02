import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { copyFile, lstat, mkdtemp, open, readFile, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createHost, httpResponse } from '../src/host.js'

const candidate = await import('../src/https-certificate.js').catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND' && error.url?.endsWith('/src/https-certificate.js')) return null
  throw error
})
const { createPublicCertificate, installPublicCertificateRoutes, protectedConfigurationMatches } = candidate ?? {}
const certificateTest = (name, options, fn) => {
  if (typeof options === 'function') { fn = options; options = {} }
  return test(name, { ...options, skip: candidate ? false : 'Public CA distribution candidate is not part of this release' }, fn)
}

const origin = 'https://fixture.local:8443'
const listeners = [{ protocol: 'http', origins: ['http://fixture.local:3000'] }, { protocol: 'https', origins: [origin] }]

async function fixture(t, large = false) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'cordiss-ca-concurrency-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const certificatePath = join(root, 'ca.crt'), key = join(root, 'fixture.key')
  const args = ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=synthetic fixture',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-keyout', key, '-out', certificatePath]
  if (large) args.push('-addext', 'subjectAltName=' + Array.from({ length: 650 }, (_, i) => `DNS:fixture-${i}.example.test`).join(','))
  execFileSync('openssl', args, { stdio: 'ignore' })
  const pem = await readFile(certificatePath), cert = new X509Certificate(pem)
  const config = { certificatePath, expectedSha256: createHash('sha256').update(cert.raw).digest('hex'), httpsUrl: origin }
  return { root, certificatePath, key, pem, cert, config }
}

certificateTest('overlapping readers share one checked batch, are bounded, and do not share mutable DER buffers', { timeout: 30_000 }, async t => {
  const f = await fixture(t, true)
  const source = await createPublicCertificate(f.config, listeners)
  assert.equal(source.status, 200)
  const probe = await open(f.certificatePath, 'r')
  const prototype = Object.getPrototypeOf(probe), previous = prototype.read
  let reads = 0
  prototype.read = function (...args) { reads++; return previous.apply(this, args) }
  try {
    const started = performance.now()
    const result = await Promise.allSettled(Array.from({ length: 72 }, () => source.read()))
    const duration = Math.round(performance.now() - started)
    const successes = result.filter(item => item.status === 'fulfilled')
    const failures = result.filter(item => item.status === 'rejected')
    assert.equal(successes.length, 64)
    assert.equal(failures.length, 8)
    assert.ok(failures.every(item => item.reason.message === 'unavailable'))
    assert.equal(reads, f.pem.length, 'One actual checked file read serves the overlapping batch')
    assert.deepEqual(successes[0].value.der, f.cert.raw)
    assert.notStrictEqual(successes[0].value.der, successes[1].value.der)
    successes[0].value.der.fill(0)
    assert.deepEqual(successes[1].value.der, f.cert.raw)
    assert.deepEqual((await source.read()).der, f.cert.raw)
    assert.equal(reads, 2 * f.pem.length, 'The next batch rereads the file rather than using a cache')
    console.log(`Synthetic public CA ${f.pem.length} bytes: 64 served, 8 rejected, ${duration} ms`)
  } finally { prototype.read = previous; await probe.close() }
})

certificateTest('a replacement during a shared read rejects and latches every waiter', { timeout: 30_000 }, async t => {
  const f = await fixture(t, true)
  const source = await createPublicCertificate(f.config, listeners)
  assert.equal(source.status, 200)
  const probe = await open(f.certificatePath, 'r')
  const prototype = Object.getPrototypeOf(probe), previous = prototype.read
  let reached, release, count = 0
  const waiting = new Promise(resolve => { reached = resolve })
  const gate = new Promise(resolve => { release = resolve })
  prototype.read = function (buffer, offset, length, position) {
    if (position === 128) { count++; reached(); return gate.then(() => previous.call(this, buffer, offset, length, position)) }
    return previous.call(this, buffer, offset, length, position)
  }
  try {
    const result = Promise.allSettled(Array.from({ length: 8 }, () => source.read()))
    await Promise.race([waiting, delay(5000, undefined, { ref: false }).then(() => { throw new Error('fixture read did not start') })])
    await rename(f.certificatePath, f.certificatePath + '.original')
    await writeFile(f.certificatePath, f.pem, { mode: 0o644 })
    release()
    const settled = await result
    assert.equal(count, 1, 'Only one file read was in flight')
    assert.ok(settled.every(item => item.status === 'rejected' && item.reason.message === 'unavailable'))
    await unlink(f.certificatePath)
    await rename(f.certificatePath + '.original', f.certificatePath)
    await assert.rejects(source.read(), { message: 'unavailable' })
  } finally { release(); prototype.read = previous; await probe.close() }
})

certificateTest('anonymous Host requests are bounded while a certificate batch is in flight', { timeout: 30_000 }, async t => {
  const f = await fixture(t, true)
  const host = await createHost()
  t.after(() => host.close())
  const { port } = await host.listen(0)
  const httpOrigin = `http://127.0.0.1:${port}`
  const configured = [{ protocol: 'http', origins: [httpOrigin] }, { protocol: 'https', origins: [origin] }]
  await installPublicCertificateRoutes(host, f.config, configured, httpResponse)
  const probe = await open(f.certificatePath, 'r'), prototype = Object.getPrototypeOf(probe), previous = prototype.read
  let reached, release, count = 0
  const waiting = new Promise(resolve => { reached = resolve })
  const gate = new Promise(resolve => { release = resolve })
  prototype.read = function (buffer, offset, length, position) {
    if (position === 128) { count++; reached(); return gate.then(() => previous.call(this, buffer, offset, length, position)) }
    return previous.call(this, buffer, offset, length, position)
  }
  function fetchCertificate() {
    return new Promise((resolve, reject) => {
      const req = request(httpOrigin + '/v1/system/https-certificate', response => {
        const chunks = []
        response.on('data', chunk => chunks.push(chunk))
        response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks) }))
      })
      req.on('error', reject); req.end()
    })
  }
  try {
    const early = []
    const jobs = Array.from({ length: 72 }, () => fetchCertificate().then(result => { early.push(result); return result }))
    await Promise.race([waiting, delay(5000, undefined, { ref: false }).then(() => { throw new Error('fixture read did not start') })])
    const deadline = Date.now() + 5000
    while (early.length < 8 && Date.now() < deadline) await delay(10)
    assert.equal(early.length, 8)
    assert.ok(early.every(item => item.status === 503 && !item.body.includes(Buffer.from(f.certificatePath))))
    release()
    const settled = await Promise.all(jobs)
    assert.equal(settled.filter(item => item.status === 200).length, 64)
    assert.equal(settled.filter(item => item.status === 503).length, 8)
    assert.ok(settled.filter(item => item.status === 200).every(item => item.body.equals(f.cert.raw)))
    assert.equal(count, 1)
    const next = await fetchCertificate()
    assert.equal(next.status, 200)
    assert.deepEqual(next.body, f.cert.raw)
    assert.equal(count, 2)
  } finally { release(); prototype.read = previous; await probe.close() }
})

certificateTest('expiration during an overlapping batch rejects all waiters and latches', { timeout: 30_000 }, async t => {
  const f = await fixture(t, true)
  let now = Date.now()
  const source = await createPublicCertificate(f.config, listeners, { now: () => now })
  assert.equal(source.status, 200)
  const jobs = Promise.allSettled(Array.from({ length: 8 }, () => source.read()))
  now = Date.parse(f.cert.validTo) + 1
  assert.ok((await jobs).every(item => item.status === 'rejected' && item.reason.message === 'unavailable'))
  now = Date.now()
  await assert.rejects(source.read(), { message: 'unavailable' })
})

certificateTest('each waiter checks the time again after its shared batch completes', async t => {
  const f = await fixture(t)
  const valid = Date.now(), expired = Date.parse(f.cert.validTo) + 1
  let calls = 0
  // First call is startup, second validates the batch; the first consumer's
  // third check crosses expiry even though the batch itself was still valid.
  const source = await createPublicCertificate(f.config, listeners, { now: () => ++calls === 3 ? expired : valid })
  assert.equal(source.status, 200)
  const result = await Promise.allSettled(Array.from({ length: 8 }, () => source.read()))
  assert.ok(result.every(item => item.status === 'rejected' && item.reason.message === 'unavailable'))
  assert.ok(calls >= 3)
  await assert.rejects(source.read(), { message: 'unavailable' })
})

certificateTest('the certificate footer is the last byte read from a file containing a concatenated key', async t => {
  const f = await fixture(t)
  const combined = join(f.root, 'combined.crt')
  await writeFile(combined, Buffer.concat([f.pem, await readFile(f.key)]), { mode: 0o600 })
  const probe = await open(combined, 'r'), prototype = Object.getPrototypeOf(probe), previous = prototype.read
  let furthest = 0
  prototype.read = function (buffer, offset, length, position) {
    if (Number.isSafeInteger(position)) furthest = Math.max(furthest, position + length)
    return previous.call(this, buffer, offset, length, position)
  }
  try {
    assert.equal((await createPublicCertificate({ ...f.config, certificatePath: combined }, listeners)).status, 503)
    assert.equal(furthest, f.pem.length)
  } finally { prototype.read = previous; await probe.close() }
})

certificateTest('root-owned sticky directories may be ancestors but not direct parents of CA or configuration', async t => {
  const f = await fixture(t)
  const sticky = await realpath('/tmp')
  const meta = await lstat(sticky)
  if (meta.uid !== 0 || !(meta.mode & 0o1000) || !(meta.mode & 0o022)) return t.skip('No root-owned writable sticky fixture directory')
  const cert = join(sticky, `cordiss-ca-${randomUUID()}.crt`)
  const config = join(sticky, `cordiss-config-${randomUUID()}.json`)
  t.after(async () => { await Promise.all([unlink(cert).catch(() => {}), unlink(config).catch(() => {})]) })
  await copyFile(f.certificatePath, cert)
  const json = '{"synthetic":true}'
  await writeFile(config, json, { flag: 'wx', mode: 0o600 })
  assert.equal((await createPublicCertificate({ ...f.config, certificatePath: cert }, listeners)).status, 503)
  assert.equal(await protectedConfigurationMatches(config, json), false)
  const child = join(f.root, 'config.json')
  await writeFile(child, json, { mode: 0o600 })
  assert.equal(await protectedConfigurationMatches(child, json), true)
  assert.equal((await createPublicCertificate(f.config, listeners)).status, 200)
})
