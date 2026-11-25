import assert from 'node:assert/strict'
import test from 'node:test'
import { vaultMessages } from '../messages.js'

test('Chinese and English catalogs cover the same scoped vault messages', () => {
  const chinese = Object.keys(vaultMessages['zh-CN']).sort()
  const english = Object.keys(vaultMessages.en).sort()
  assert.deepEqual(chinese, english)
  assert.ok(chinese.includes('vault.title'))
  for (const key of chinese) {
    assert.match(key, /^vault\./)
    assert.ok(vaultMessages['zh-CN'][key].trim())
    assert.ok(vaultMessages.en[key].trim())
  }
})
