import assert from 'node:assert/strict'
import { chmod, link, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { readConfiguration } from '../src/configuration.js'
import { readTrustedCacheProxyToken, trustedCacheProxyFilename } from '../src/trusted-cache-proxy.js'

test('Linux deployment settings retain loopback defaults and require explicit trusted values', async () => {
  const standard = await readConfiguration({ PORT: '0' })
  assert.equal(standard.bindHost, '127.0.0.1')
  const container = await readConfiguration({ PORT: '3000', CORDISS_BIND_HOST: '0.0.0.0',
    CORDISS_ORIGIN: 'https://cordiss.example.test', CORDISS_PROXY_DNS_SOCKET: '/run/mihomo/controller.sock' })
  assert.equal(container.bindHost, '0.0.0.0')
  assert.equal(container.origin, 'https://cordiss.example.test')
  assert.equal(container.proxyDnsSocket, '/run/mihomo/controller.sock')
  await assert.rejects(readConfiguration({ CORDISS_BIND_HOST: 'example.test' }), /bind address/)
  await assert.rejects(readConfiguration({ CORDISS_PROXY_DNS_SOCKET: 'relative.sock' }), /DNS socket/)
})

test('a proxy proof is loaded only from a private, owned, regular file', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-trusted-proxy-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, trustedCacheProxyFilename), token = Buffer.alloc(32, 9).toString('base64url')
  assert.equal(await readTrustedCacheProxyToken(dir), undefined)
  await writeFile(path, token, { mode: 0o400 })
  assert.equal(await readTrustedCacheProxyToken(dir), token)
  await chmod(path, 0o644)
  assert.equal(await readTrustedCacheProxyToken(dir), undefined)
  await chmod(path, 0o400)
  const second = join(dir, 'hard-link')
  await link(path, second)
  assert.equal(await readTrustedCacheProxyToken(dir), undefined)
  await rm(second); await rm(path)
  await symlink('/dev/null', path)
  assert.equal(await readTrustedCacheProxyToken(dir), undefined)
})

test('the development cache exception cannot be enabled on a public listener', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-loopback-policy-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'config.json')
  await writeFile(file, JSON.stringify({ allowLoopbackSecureContext: true, bindHost: '0.0.0.0' }))
  await assert.rejects(readConfiguration({ CORDISS_SERVER_CONFIG: file }), /requires a loopback HTTP listener/)
  await writeFile(file, JSON.stringify({ allowLoopbackSecureContext: true, bindHost: '127.0.0.1', origin: 'https://fixture.example' }))
  await assert.rejects(readConfiguration({ CORDISS_SERVER_CONFIG: file }), /requires a loopback HTTP listener/)
  await assert.rejects(readConfiguration({ CORDISS_ALLOW_LOOPBACK_SECURE_CONTEXT: '1', CORDISS_BIND_HOST: '0.0.0.0' }), /requires a loopback HTTP listener/)
  assert.equal((await readConfiguration({ PORT: '0', CORDISS_ALLOW_LOOPBACK_SECURE_CONTEXT: '1' })).allowLoopbackSecureContext, true)
})
