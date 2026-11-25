import assert from 'node:assert/strict'
import test from 'node:test'
import { modelCategories, modelGroups, modelMetadata, nextPricingChange, providerDescriptionKey } from '../plugins/model-services/model-catalog.js'

const openai = { provider: 'openai-compatible', baseUrl: 'https://api.openai.com/v1/', capabilities: ['chat', 'responses', 'audio'],
  models: ['gpt-4o-mini', 'gpt-4o-mini-tts', 'whisper-1', 'mystery'], modelCapabilities: {
    'gpt-4o-mini': ['chat', 'responses'], 'gpt-4o-mini-tts': ['audio'], 'whisper-1': ['audio'],
  } }
test('model groups count explicit or verified capabilities once and leave unknown models unclassified', () => {
  assert.deepEqual(modelGroups(openai).map(item => [item.category, item.ids.length]),
    [['text', 1], ['speech', 1], ['transcription', 1], ['unclassified', 1]])
  assert.deepEqual(modelCategories({ ...openai, modelCapabilities: { mystery: ['chat', 'images'] } }, 'mystery'), ['text', 'image'])
  assert.deepEqual(modelCategories({ ...openai, modelCapabilities: {} }, 'mystery'), ['unclassified'])
})
test('prices never transfer to a compatible proxy or survive their review window', () => {
  assert.equal(modelMetadata(openai, 'gpt-4o-mini', Date.parse('2026-11-21')).price.input, '0.15')
  const proxy = { ...openai, baseUrl: 'https://custom.example/v1/' }
  assert.equal(modelMetadata(proxy, 'gpt-4o-mini', Date.parse('2026-11-21')).price.kind, 'unknown')
  assert.equal(modelMetadata(openai, 'gpt-4o-mini', Date.parse('2027-02-01')).price.kind, 'unknown')
  assert.equal(providerDescriptionKey(proxy), 'providerDescriptionCustom')
})
test('Fish web credit pricing and time-limited free API pricing stay separate', () => {
  const fish = { provider: 'fish-audio', baseUrl: 'https://api.fish.audio/v1/', models: [], modelCapabilities: {} }
  const web = { ...fish, provider: 'fish-mcp', baseUrl: 'https://api.fish.audio/mcp/' }
  assert.equal(modelMetadata(fish, 's2.1-pro-free', Date.parse('2026-11-21')).price.kind, 'fishFree')
  assert.equal(modelMetadata(fish, 's2.1-pro-free', Date.parse('2026-11-29T09:59:59Z')).price.kind, 'fishFree')
  assert.equal(modelMetadata(fish, 's2.1-pro-free', Date.parse('2026-11-29T10:00:00Z')).price.kind, 'unknown')
  assert.equal(nextPricingChange(Date.parse('2026-11-29T09:59:59Z')), Date.parse('2026-11-29T10:00:00Z'))
  assert.equal(nextPricingChange(Date.parse('2026-11-29T10:00:00Z')), Date.parse('2026-12-01T08:00:00Z'))
  assert.equal(modelMetadata(fish, 's2.1-pro-free', Date.parse('2026-11-21')).url, 'https://fish.audio/blog/s2-1-pro-free-api/')
  assert.equal(modelMetadata(fish, 'drama-3', Date.parse('2026-12-01T07:59:59Z')).price.kind, 'fishPromo')
  assert.equal(modelMetadata(fish, 'drama-3', Date.parse('2026-12-01T08:00:00Z')).price.kind, 'fishApi')
  assert.equal(modelMetadata(web, 'fish-mcp-tts', Date.parse('2026-11-21')).price.kind, 'fishWeb')
  assert.deepEqual(modelCategories(web, 'fish-mcp-tts'), ['speech'])
})
