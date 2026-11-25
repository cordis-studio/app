import assert from 'node:assert/strict'
import test from 'node:test'
import { createAccountAvatarLoader } from '../plugins/model-services/model-account-avatars.js'

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgUGj4DwACZAGgLoXfCgAAAABJRU5ErkJggg=='
const response = avatar => ({ ok: true, json: async () => ({ avatar, displayName: 'private value must be ignored' }) })
const delay = () => new Promise(resolve => setImmediate(resolve))

test('only authorized bounded identity PNG data is returned', async () => {
  let payload = png, requests = 0
  const encoded = png.slice('data:image/png;base64,'.length)
  const oversize = Buffer.from(encoded, 'base64'); oversize.writeUInt32BE(257, 16)
  const missingEnd = Buffer.from(encoded, 'base64'); missingEnd[missingEnd.length - 1] ^= 1
  const badHeaderLength = Buffer.from(encoded, 'base64'); badHeaderLength.writeUInt32BE(12, 8)
  const load = createAccountAvatarLoader({ fetcher: async (url, options) => {
    requests++
    assert.equal(url, `/v1/plugins/identity/profiles/${id(1)}`)
    assert.equal(options.credentials, 'same-origin'); assert.equal(options.redirect, 'error'); assert.equal(options.cache, 'no-store')
    return response(payload)
  } })
  const signal = new AbortController().signal
  assert.equal(await load(id(1), signal), png)
  for (const invalid of ['https://example.invalid/tracker', 'data:image/svg+xml;base64,PHN2Zz4=',
    png.replace('iVBORw0K', 'AAAAAAAA'), png + 'A', 'data:image/png;base64,' + 'A'.repeat(400000),
    'data:image/png;base64,' + oversize.toString('base64'), 'data:image/png;base64,' + missingEnd.toString('base64'),
    'data:image/png;base64,' + badHeaderLength.toString('base64'), null]) {
    payload = invalid; assert.equal(await load(id(1), signal), null)
  }
  assert.equal(await load('../outside', signal), null)
  assert.equal(requests, 10)
})

test('denial and errors never keep a previous avatar', async () => {
  let mode = 'ok'
  const load = createAccountAvatarLoader({ fetcher: async () => {
    if (mode === 'denied') return { ok: false, status: 404 }
    if (mode === 'error') throw new Error('unavailable')
    return response(png)
  } })
  const signal = new AbortController().signal
  assert.equal(await load(id(1), signal), png)
  mode = 'denied'; assert.equal(await load(id(1), signal), null)
  mode = 'error'; assert.equal(await load(id(1), signal), null)
})

test('visible requests are bounded to four and queued requests abort without fetching', async () => {
  const gates = [], called = []
  const load = createAccountAvatarLoader({ fetcher: (url, { signal }) => new Promise(resolve => {
    called.push(url); gates.push({ resolve, signal })
  }) })
  const controllers = Array.from({ length: 6 }, () => new AbortController())
  const results = controllers.map((controller, index) => load(id(index), controller.signal))
  await delay(); assert.equal(called.length, 4)
  controllers[4].abort(); assert.equal(await results[4], null)
  gates[0].resolve(response(png)); await delay(); assert.equal(called.length, 5)
  assert(!called.some(url => url.endsWith(id(4))))
  for (const gate of gates.slice(1)) gate.resolve(response(png))
  await Promise.all(results)
})

test('a response that arrives after cancellation is discarded', async () => {
  let complete
  const load = createAccountAvatarLoader({ fetcher: async () => new Promise(resolve => { complete = resolve }) })
  const controller = new AbortController(), promise = load(id(1), controller.signal)
  await delay(); controller.abort(); complete(response(png))
  assert.equal(await promise, null)
})
