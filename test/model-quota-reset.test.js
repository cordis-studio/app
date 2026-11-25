import assert from 'node:assert/strict'
import test from 'node:test'
import { quotaReset, quotaResetTime } from '../plugins/model-services/quota-reset.js'

test('quota countdown follows the actual instant and handles missing or past times', () => {
  const now = Date.parse('2026-11-23T00:00:00Z')
  assert.equal(quotaReset(null, now, 'zh-CN').state, 'unknown')
  assert.equal(quotaReset('invalid', now, 'zh-CN').state, 'unknown')
  assert.equal(quotaReset('2026-11-22T23:59:59Z', now, 'zh-CN').state, 'passed')
  assert.equal(quotaReset('2026-11-23T00:00:00Z', now, 'zh-CN').state, 'passed')
  assert.equal(quotaReset('2026-11-23T00:00:00.001Z', now, 'zh-CN').duration, '1秒')
  assert.equal(quotaReset('2026-11-23T04:15:00Z', now, 'zh-CN').duration, '4小时15分钟')
  assert.equal(quotaReset('2026-11-23T04:15:00Z', now, 'en').duration, '4 hr, 15 min')
  assert.equal(quotaReset('2026-11-24T03:00:00Z', now, 'zh-CN').duration, '1天3小时')
  assert.equal(quotaReset('2026-11-23T00:00:05Z', now + 3000, 'zh-CN').duration, '2秒')
  assert.match(quotaResetTime(now + 123, 'en'), /00\.123/)
})
