import assert from 'node:assert/strict'
import test from 'node:test'
import { providerBrand } from '../plugins/model-services/provider-brand.js'

test('provider marks require an exact official HTTPS endpoint and matching protocol', () => {
  const examples = [
    [{ provider: 'openai-compatible', baseUrl: 'https://api.openai.com/v1/' }, 'openai'],
    [{ baseUrl: 'https://API.OPENAI.COM/v1' }, 'openai'],
    [{ provider: 'anthropic', baseUrl: 'https://api.anthropic.com/v1/' }, 'anthropic'],
    [{ provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/' }, 'gemini'],
    [{ provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1/' }, 'gemini'],
    [{ provider: 'fish-audio', baseUrl: 'https://api.fish.audio/v1/' }, 'fish-audio'],
    [{ provider: 'pixai', baseUrl: 'https://api.pixai.art/v2/' }, 'pixai'],
    [{ provider: 'cli-proxy', baseUrl: 'https://api.openai.com/v1/' }, null],
    [{ name: 'OpenAI', provider: 'openai-compatible', baseUrl: 'https://example.invalid/v1/' }, null],
    [{ provider: 'openai-compatible', baseUrl: 'https://api.openai.com.attacker.invalid/v1/' }, null],
    [{ provider: 'openai-compatible', baseUrl: 'https://api.openai.com:444/v1/' }, null],
    [{ provider: 'openai-compatible', baseUrl: 'http://api.openai.com/v1/' }, null],
    [{ provider: 'openai-compatible', baseUrl: 'https://api.openai.com/v1/custom' }, null],
    [{ provider: 'anthropic', baseUrl: 'https://api.openai.com/v1/' }, null],
    [{ provider: 'fish-audio', baseUrl: 'http://127.0.0.1:8321/v1/' }, null],
    [{ provider: 'pixai', baseUrl: 'https://api.pixai.art/v1/' }, null],
    [{ provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com.evil.invalid/v1/' }, null],
    [{ provider: 'openai-compatible', baseUrl: 'https://api.openai.com/v1?proxy=1' }, null],
    [{ provider: 'openai-compatible', baseUrl: 'https://user@api.openai.com/v1/' }, null],
    [null, null], [{ baseUrl: 'not a URL' }, null],
  ]
  for (const [source, expected] of examples) assert.equal(providerBrand(source), expected, JSON.stringify(source))
})
