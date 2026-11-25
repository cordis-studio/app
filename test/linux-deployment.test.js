import assert from 'node:assert/strict'
import test from 'node:test'
import { readConfiguration } from '../src/configuration.js'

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
