import assert from 'node:assert/strict'
import test from 'node:test'
import { assertManagedConfigMutation, managedConfigSnapshot } from '../plugins/model-services/managed-proxy-config-guard.js'

const origin = 'https://127.0.0.1:12345/v8/management/'
const original = `host: 127.0.0.1\nport: 12345\ntls:\n  enable: false\nserver:\n  host: 127.0.0.1\n  port: 12345\n  tls:\n    enable: true\n    cert: /fixture/cert\n    key: /fixture/key\nmanagement:\n  secret-key: synthetic-management\n  disable-control-panel: true\naccess:\n  api-keys: [synthetic-api]\n  other: true\napi-keys:\n  codex: []\nrouting:\n  retry: 1\n`
const expected = { port: 12345, certificatePath: '/fixture/cert', privateKeyPath: '/fixture/key',
  apiKey: 'synthetic-api', managementKey: 'synthetic-management' }
async function run(path, method, body, isYaml = false) {
  const snapshot = await managedConfigSnapshot(original, expected)
  const request = new Request(new URL(path, origin), { method, ...(body === undefined ? {} : {
    body: isYaml ? body : typeof body === 'string' ? body : JSON.stringify(body) }) })
  await assertManagedConfigMutation(request, original, snapshot)
}
const server = { host: '127.0.0.1', port: 12345, tls: { enable: true, cert: '/fixture/cert', key: '/fixture/key' } }

test('unchanged protected fields permit server, management, access and full config saves', async () => {
  await run('config/server', 'PUT', { ...server, commercial: false })
  await run('config/management', 'PUT', { 'secret-key': 'synthetic-management', 'disable-control-panel': false })
  await run('config/access', 'PUT', { 'api-keys': ['synthetic-api'], other: false })
  await run('config', 'PUT', { server, management: { 'secret-key': 'synthetic-management' }, access: { 'api-keys': ['synthetic-api'] }, routing: { retry: 2 } })
  await run('config.yaml', 'PUT', original, true)
  await run('config', 'PATCH', { routing: { retry: 2 } })
  await run('config/server', 'PATCH', { 'commercial-mode': true })
  await run('config/field', 'DELETE')
  await run('credentials/status', 'PATCH', { name: 'synthetic', disabled: true })
  await run('plugins/example/config', 'PUT', { enabled: true })
  await run('config/api-keys/codex', 'PUT', [{ 'api-key': 'synthetic-upstream' }])
})

test('rejects changes or removal of protected fields across root and nested v8 mutations', async () => {
  for (const [path, method, body] of [
    ['config', 'PUT', { routing: { retry: 2 } }],
    ['config', 'PATCH', { server: null }],
    ['config/server', 'PUT', { port: 12345, tls: server.tls }],
    ['config/server/tls', 'PATCH', { enable: false }],
    ['config/server/tls/key', 'DELETE'],
    ['config/server/port', 'PUT', 23456],
    ['config/management', 'PUT', { 'disable-control-panel': true }],
    ['config/management/secret-key', 'PUT', 'different'],
    ['config/access/api-keys', 'PATCH', ['other']],
    ['config/access', 'DELETE'],
    ['config%2Fserver%2Ftls%2Fenable', 'PUT', false],
  ]) await assert.rejects(run(path, method, body), { code: 'managed_proxy_protected_field' })
})

test('rejects unsafe v0 edits, duplicate YAML/JSON keys and complex or prototype keys', async () => {
  const v0 = '/v0/management/'
  await assert.rejects(run(v0 + 'api-keys', 'PUT', ['other']), { code: 'managed_proxy_protected_field' })
  await assert.rejects(run(v0 + 'config.yaml', 'PUT', original.replace('port: 12345', 'port: 23456'), true), { code: 'managed_proxy_protected_field' })
  await assert.rejects(run('config.yaml', 'PUT', original + '\nserver: {}\n', true), { code: 'managed_proxy_protected_field' })
  await assert.rejects(run('config.yaml', 'PUT', original + '\n? [a, b]\n: invalid\n', true), { code: 'managed_proxy_protected_field' })
  await assert.rejects(run('config', 'PATCH', '{"routing":{},"routing":{"retry":2}}'), { code: 'managed_proxy_protected_field' })
  await assert.rejects(run('config', 'PATCH', '{"__proto__":{"server":{"port":9}}}'), { code: 'managed_proxy_protected_field' })
  await assert.rejects(run('config/constructor/prototype', 'PUT', { port: 9 }), { code: 'managed_proxy_protected_field' })
})
