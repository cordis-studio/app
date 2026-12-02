import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { chmod, chown, copyFile, link, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { join } from 'node:path'
import test from 'node:test'
import { startApplication } from '../src/application.js'
import { readConfiguration } from '../src/configuration.js'
import { createHost, httpResponse } from '../src/host.js'

const candidate = await import('../src/https-certificate.js').catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND' && error.url?.endsWith('/src/https-certificate.js')) return null
  throw error
})
const { createPublicCertificate, installPublicCertificateRoutes, protectedConfigurationMatches } = candidate ?? {}
const certificateTest = (name, options, fn) => test(name,
  { ...options, skip: candidate ? false : 'Public CA distribution candidate is not part of this release' }, fn)

const infoPath = '/v1/system/https-certificate/info'
const certPath = '/v1/system/https-certificate'
const origins = ['http://fixture.local:3300', 'https://fixture.local:8443']

async function fixture(t) {
  const base = await realpath('/tmp')
  const root = await mkdtemp(join(base, 'cordiss-ca-fixture-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const certificatePath = join(root, 'public-ca.crt')
  const key = join(root, 'synthetic-ca.key')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key,
    '-out', certificatePath, '-days', '2', '-subj', '/CN=synthetic fixture root',
    '-addext', 'basicConstraints=critical,CA:TRUE'], { stdio: 'ignore' })
  const pem = await readFile(certificatePath)
  const cert = new X509Certificate(pem)
  const expectedSha256 = createHash('sha256').update(cert.raw).digest('hex')
  const config = { certificatePath, expectedSha256, httpsUrl: origins[1] }
  const groups = [...new Set(process.getgroups?.().filter(group => group > 0) ?? [])]
  const listeners = [
    { socketPath: join(root, 'http', 'app.sock'), protocol: 'http', gid: groups[0], origins: [origins[0]] },
    { socketPath: join(root, 'https', 'app.sock'), protocol: 'https', gid: groups[1], origins: [origins[1]] },
  ]
  return { root, certificatePath, key, pem, cert, config, groups, listeners }
}

async function socketDirectories({ root, groups }) {
  if (groups.length < 2) throw new Error('Two supplementary groups are required')
  for (const [name, group] of [['http', groups[0]], ['https', groups[1]]]) {
    const directory = join(root, name)
    await mkdir(directory)
    await chown(directory, process.getuid(), group)
    await chmod(directory, 0o2710)
  }
}

function call(listener, origin, path, { method = 'GET', headers = {}, rawHeaders } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: listener.socketPath, path, method, headers: rawHeaders ?? {
      Host: new URL(origin).host, 'X-Cordiss-Client-IP': '192.0.2.44', ...headers,
    } }, response => {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }))
    })
    req.on('error', reject)
    req.end()
  })
}

certificateTest('valid CA metadata and DER are delivered by the real dual-socket application before login', { timeout: 30_000 }, async t => {
  const f = await fixture(t)
  if (f.groups.length < 2) return t.skip('Two supplementary groups are required')
  await socketDirectories(f)
  await chmod(f.certificatePath, 0o444) // Public read-only files do not require mode 0600.
  const configFile = join(f.root, 'server.json')
  await writeFile(configFile, JSON.stringify({ dataDirectory: join(f.root, 'data'), trustedListeners: f.listeners,
    passkeyOrigins: [], oidcOrigins: [], pluginStore: [], httpsCertificate: f.config }), { mode: 0o644 })
  assert.equal(await protectedConfigurationMatches(configFile, await readFile(configFile, 'utf8')), true)
  const config = await readConfiguration({ CORDISS_SERVER_CONFIG: configFile })
  const app = await startApplication(config)
  t.after(() => app.close())
  for (const [index, origin] of origins.entries()) {
    const info = await call(f.listeners[index], origin, infoPath)
    assert.equal(info.status, 200)
    assert.deepEqual(JSON.parse(info.body), { downloadUrl: certPath, fingerprint: f.cert.fingerprint256, httpsUrl: origins[1] })
    assert.equal(info.headers['cache-control'], 'no-store')
    assert.equal(info.headers['x-content-type-options'], 'nosniff')
    assert.equal(info.headers['access-control-allow-origin'], undefined)
    const cert = await call(f.listeners[index], origin, certPath)
    assert.equal(cert.status, 200)
    assert.deepEqual(cert.body, f.cert.raw)
    assert.equal(cert.body.includes(Buffer.from('PRIVATE KEY')), false)
    assert.equal(cert.headers['content-type'], 'application/pkix-cert')
    assert.equal(cert.headers['content-disposition'], 'attachment; filename="cordiss-root-ca.cer"')
    assert.equal(cert.headers['x-content-type-options'], 'nosniff')
    assert.equal(cert.headers['cache-control'], 'no-store')
    assert.equal(Number(cert.headers['content-length']), cert.body.length)
    assert.equal(cert.headers.location, undefined)
    const head = await call(f.listeners[index], origin, certPath, { method: 'HEAD' })
    assert.equal(head.status, 200)
    assert.equal(head.body.length, 0)
    assert.equal(Number(head.headers['content-length']), cert.body.length)
    for (const path of [certPath + '?', certPath + '?path=synthetic-ca.key', infoPath + '?next=https://evil.test',
      certPath + '/private', '/v1/system/https-certificatex']) {
      const rejected = await call(f.listeners[index], origin, path)
      assert.equal(rejected.status, 404, path)
      assert.equal(rejected.headers.location, undefined)
      assert.equal(rejected.body.includes(f.cert.raw), false)
    }
    assert.equal((await call(f.listeners[index], origin, certPath, { headers: { Host: 'evil.test' } })).status, 421)
    assert.equal((await call(f.listeners[index], origin, certPath, { headers: { Host: new URL(origins[1 - index]).host } })).status, 421)
    assert.equal((await call(f.listeners[index], origin, certPath, { rawHeaders: ['Host', new URL(origin).host,
      'Host', new URL(origin).host, 'X-Cordiss-Client-IP', '192.0.2.44'] })).status, 421)
    assert.equal((await call(f.listeners[index], origin, certPath, { headers: { Origin: origins[1 - index] } })).status, 403)
    const forwarded = await call(f.listeners[index], origin, infoPath, { headers: { 'X-Forwarded-Proto': 'https',
      'X-Forwarded-Host': 'evil.test', Forwarded: 'host=evil.test;proto=https' } })
    assert.equal(JSON.parse(forwarded.body).httpsUrl, origins[1])
    assert.equal((await call(f.listeners[index], origin, certPath, { method: 'POST' })).status, 405)
  }
  // Even a byte-for-byte replacement is refused until a controlled restart.
  await rename(f.certificatePath, f.certificatePath + '.old')
  await writeFile(f.certificatePath, f.pem, { mode: 0o444 })
  assert.equal((await call(f.listeners[0], origins[0], infoPath)).status, 503)
  assert.equal((await call(f.listeners[1], origins[1], certPath)).status, 503)
  assert.equal((await call(f.listeners[0], origins[0], '/v1/status')).status, 200)
  await unlink(f.certificatePath)
  await rename(f.certificatePath + '.old', f.certificatePath)
  assert.equal((await call(f.listeners[0], origins[0], certPath)).status, 503)
})

certificateTest('only one pinned current self-signed CA in a protected PEM file is accepted', { timeout: 30_000 }, async t => {
  const f = await fixture(t)
  const root = (config = f.config, now) => createPublicCertificate(config, f.listeners, now === undefined ? undefined : { now: () => now })
  assert.equal((await root(undefined)).status, 200)
  assert.equal((await createPublicCertificate(undefined, f.listeners)).status, 404)
  assert.equal((await root({ ...f.config, expectedSha256: '0'.repeat(64) })).status, 503)
  assert.equal((await root({ ...f.config, expectedSha256: f.config.expectedSha256.toUpperCase() })).status, 503)
  for (const url of ['https://evil.test:8443', 'http://fixture.local:3300', origins[1] + '/',
    origins[1] + '?x=1', origins[1] + '/path', 'https://user:pass@fixture.local:8443']) {
    assert.equal((await root({ ...f.config, httpsUrl: url })).status, 503, url)
  }
  assert.equal((await root(f.config, Date.parse(f.cert.validTo) + 1)).status, 503)
  assert.equal((await root(f.config, NaN)).status, 503)
  const key = await readFile(f.key) // Generated for this fixture only.
  const combined = join(f.root, 'combined.pem')
  const double = join(f.root, 'double.pem')
  const binary = join(f.root, 'binary.cer')
  const oversized = join(f.root, 'oversized.pem')
  const linkPath = join(f.root, 'symlink.pem')
  await writeFile(combined, Buffer.concat([f.pem, key]), { mode: 0o644 })
  await writeFile(double, Buffer.concat([f.pem, f.pem]), { mode: 0o644 })
  await writeFile(binary, f.cert.raw, { mode: 0o644 })
  await writeFile(oversized, Buffer.alloc(32 * 1024 + 1, 65), { mode: 0o644 })
  await symlink(f.certificatePath, linkPath)
  for (const path of [f.key, combined, double, binary, oversized, linkPath]) {
    assert.equal((await root({ ...f.config, certificatePath: path })).status, 503, path)
  }
  const leaf = join(f.root, 'leaf.crt')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(f.root, 'leaf.key'),
    '-out', leaf, '-days', '2', '-subj', '/CN=synthetic non-CA', '-addext', 'basicConstraints=critical,CA:FALSE'], { stdio: 'ignore' })
  const leafPin = createHash('sha256').update(new X509Certificate(await readFile(leaf)).raw).digest('hex')
  assert.equal((await root({ ...f.config, certificatePath: leaf, expectedSha256: leafPin })).status, 503)
  const linkOriginal = join(f.root, 'hard-original.crt'), hardLink = join(f.root, 'hard-link.crt')
  await copyFile(f.certificatePath, linkOriginal)
  await link(linkOriginal, hardLink)
  assert.equal((await root({ ...f.config, certificatePath: hardLink })).status, 503)
  const unsafe = join(f.root, 'unsafe')
  await mkdir(unsafe)
  await copyFile(f.certificatePath, join(unsafe, 'ca.crt'))
  await chmod(unsafe, 0o777)
  assert.equal((await root({ ...f.config, certificatePath: join(unsafe, 'ca.crt') })).status, 503)
  await chmod(unsafe, 0o700)
  let time = Date.now()
  const running = await createPublicCertificate(f.config, f.listeners, { now: () => time })
  assert.equal(running.status, 200)
  assert.deepEqual((await running.read()).der, f.cert.raw)
  time = Date.parse(f.cert.validTo) + 1
  await assert.rejects(running.read(), /unavailable/)
  time = Date.now()
  await assert.rejects(running.read(), /unavailable/) // invalidation is latched until restart
})

certificateTest('bad or absent certificate configuration fails closed without breaking other Host routes', { timeout: 30_000 }, async t => {
  const f = await fixture(t)
  if (f.groups.length < 2) return t.skip('Two supplementary groups are required')
  await socketDirectories(f)
  async function run(config, expected) {
    const host = await createHost({ trustedListeners: f.listeners })
    try {
      await installPublicCertificateRoutes(host, config, f.listeners, httpResponse)
      await host.listenSockets()
      for (const [index, origin] of origins.entries()) {
        assert.equal((await call(f.listeners[index], origin, infoPath)).status, expected)
        assert.equal((await call(f.listeners[index], origin, certPath)).status, expected)
        assert.equal((await call(f.listeners[index], origin, '/v1/status')).status, 200)
      }
    } finally { await host.close() }
  }
  await run(undefined, 404)
  await run({ ...f.config, expectedSha256: '0'.repeat(64) }, 503)
  await run({ ...f.config, httpsUrl: 'https://evil.test' }, 503)
  await run({ ...f.config, certificatePath: f.key }, 503)
  const configFile = join(f.root, 'server.json')
  const config = JSON.stringify({ dataDirectory: join(f.root, 'unused-data'), trustedListeners: f.listeners, httpsCertificate: f.config })
  await writeFile(configFile, config, { mode: 0o644 })
  assert.equal((await readConfiguration({ CORDISS_SERVER_CONFIG: configFile })).httpsCertificate.httpsUrl, origins[1])
  await chmod(configFile, 0o666)
  const unsafeConfig = await readConfiguration({ CORDISS_SERVER_CONFIG: configFile })
  assert.equal(unsafeConfig.httpsCertificate, null)
  assert.equal(await protectedConfigurationMatches(configFile, config), false)
  await run(unsafeConfig.httpsCertificate, 503)
})

certificateTest('bad certificate configuration leaves the real application and sign-in options usable', { timeout: 30_000 }, async t => {
  const f = await fixture(t)
  if (f.groups.length < 2) return t.skip('Two supplementary groups are required')
  await socketDirectories(f)
  const file = join(f.root, 'server.json')
  await writeFile(file, JSON.stringify({ dataDirectory: join(f.root, 'data'), trustedListeners: f.listeners,
    pluginStore: [], httpsCertificate: { ...f.config, expectedSha256: '0'.repeat(64) } }), { mode: 0o644 })
  const app = await startApplication(await readConfiguration({ CORDISS_SERVER_CONFIG: file }))
  t.after(() => app.close())
  for (const [index, origin] of origins.entries()) {
    const denied = await call(f.listeners[index], origin, infoPath)
    assert.equal(denied.status, 503)
    assert.deepEqual(JSON.parse(denied.body), { error: 'https_certificate_unavailable' })
    assert.equal(denied.body.includes(Buffer.from(f.certificatePath)), false)
    assert.equal(denied.body.includes(Buffer.from('PRIVATE KEY')), false)
    assert.equal((await call(f.listeners[index], origin, '/v1/status')).status, 200)
    const loginOptions = await call(f.listeners[index], origin, '/v1/plugins/identity/login-options')
    assert.equal(loginOptions.status, 200)
    assert.equal(JSON.parse(loginOptions.body).origin, origin)
  }
})

test('unsupported public CA configuration is rejected instead of silently ignored', async t => {
  if (candidate) return t.skip('Public CA distribution is available')
  const directory = await mkdtemp(join(await realpath('/tmp'), 'cordiss-no-ca-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const configFile = join(directory, 'server.json')
  await writeFile(configFile, JSON.stringify({ dataDirectory: join(directory, 'data'), httpsCertificate: {
    certificatePath: join(directory, 'ca.pem'), expectedSha256: '0'.repeat(64), httpsUrl: 'https://fixture.example',
  } }))
  await assert.rejects(readConfiguration({ CORDISS_SERVER_CONFIG: configFile }), /Invalid CordisS configuration/)
})

test('unavailable public CA endpoints do not expose arbitrary files', async t => {
  if (candidate) return t.skip('Public CA distribution is available')
  const host = await createHost()
  t.after(() => host.close())
  const address = await host.listen(0)
  const origin = `http://127.0.0.1:${address.port}`
  for (const path of [infoPath, certPath, certPath + '?path=/etc/passwd']) {
    assert.equal((await fetch(origin + path)).status, 404)
  }
  assert.equal((await fetch(origin + '/v1/status')).status, 200)
})
