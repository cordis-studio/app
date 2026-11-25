import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { fetchFishAudio } from '../plugins/model-services/fish-mcp-audio.js'

const publicDns = async () => [{ address: '8.8.8.8', family: 4 }]
function fakeRequest({ status = 200, type = 'audio/mpeg', bytes = Buffer.from('ID3fixture'), headers = {} } = {}, inspect = () => {}) {
  return (url, options, callback) => {
    inspect(url, options)
    const req = new EventEmitter()
    req.destroy = () => {}
    req.end = () => {
      const response = Readable.from([bytes])
      response.statusCode = status
      response.headers = { 'content-type': type, ...headers }
      callback(response)
    }
    return req
  }
}

test('audio fetch pins public DNS and never sends the Fish OAuth token', async () => {
  const bytes = await fetchFishAudio('https://media.fish.example/file.mp3?temporary=sensitive', {
    resolve: publicDns,
    request: fakeRequest({}, (url, options) => {
      assert.equal(url.hostname, 'media.fish.example')
      assert.deepEqual(options.headers, { Accept: 'audio/mpeg', 'Accept-Encoding': 'identity' })
      options.lookup('media.fish.example', {}, (error, address, family) => {
        assert.ifError(error); assert.equal(address, '8.8.8.8'); assert.equal(family, 4)
      })
    }),
  })
  assert.equal(bytes.toString(), 'ID3fixture')
})

test('trusted DNS fallback is limited to fake IP or missing system answers and still rejects private answers', async () => {
  let queries = 0
  const queryDns = async (socket, host, signal, token) => {
    queries++; assert.equal(socket, '/tmp/trusted.sock'); assert.equal(host, 'media.example'); assert.equal(token, 'dns-secret')
    return [{ address: '8.8.8.8', family: 4 }]
  }
  const options = { socketPath: '/tmp/trusted.sock', dnsToken: 'dns-secret', queryDns, request: fakeRequest() }
  assert.equal((await fetchFishAudio('https://media.example/a', { ...options,
    resolve: async () => [{ address: '198.18.0.1', family: 4 }] })).toString(), 'ID3fixture')
  assert.equal(queries, 1)
  await assert.rejects(fetchFishAudio('https://media.example/a', { ...options,
    resolve: async () => [{ address: '192.168.1.10', family: 4 }] }))
  assert.equal(queries, 1, 'private DNS answers must not trigger a bypass')
  await assert.rejects(fetchFishAudio('https://media.example/a', { ...options, resolve: async () => [],
    queryDns: async () => [{ address: '127.0.0.1', family: 4 }] }))
})

test('audio fetch rejects local, mixed DNS, redirects, malformed media and oversized responses', async () => {
  for (const url of ['http://example.com/a', 'https://127.0.0.1/a', 'https://foo.local/a',
    'https://user:secret@example.com/a', 'https://example.com:444/a']) {
    await assert.rejects(fetchFishAudio(url, { resolve: publicDns, request: fakeRequest() }))
  }
  await assert.rejects(fetchFishAudio('https://media.example/a', {
    resolve: async () => [{ address: '8.8.8.8', family: 4 }, { address: '192.168.1.1', family: 4 }], request: fakeRequest(),
  }))
  for (const fixture of [{ status: 302 }, { type: 'text/html' }, { bytes: Buffer.from('bad') },
    { headers: { 'content-length': String(33 * 1024 * 1024) } }]) {
    await assert.rejects(fetchFishAudio('https://media.example/a', { resolve: publicDns, request: fakeRequest(fixture) }))
  }
})

test('audio fetch cancels and times out while DNS has not returned', async () => {
  const controller = new AbortController()
  let requested = false
  const fetch = options => fetchFishAudio('https://media.example/a', {
    resolve: () => new Promise(() => {}), request: () => { requested = true }, ...options,
  })
  const pending = fetch({ signal: controller.signal })
  controller.abort()
  await assert.rejects(pending, /audio_unavailable/)
  // Keep the loop alive for AbortSignal.timeout, whose timer is unref'ed by Node.
  const keepAlive = setTimeout(() => {}, 1000)
  try { await assert.rejects(fetch({ timeoutMs: 10 }), /audio_unavailable/) } finally { clearTimeout(keepAlive) }
  assert.equal(requested, false)
})

test('configured Unix DNS socket returns public answers and keeps its secret off audio requests', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-fish-dns-'))
  const socketPath = join(directory, 'dns.sock')
  const server = createServer((req, res) => {
    assert.equal(req.headers.authorization, 'Bearer dns-token')
    assert.equal(new URL(req.url, 'http://localhost').searchParams.get('type'), 'A')
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: '8.8.8.8' }] }))
  })
  server.listen(socketPath); await once(server, 'listening')
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await rm(directory, { recursive: true, force: true }) })
  const result = await fetchFishAudio('https://media.example/a', {
    socketPath, dnsToken: 'dns-token', resolve: async () => [{ address: '198.18.2.3', family: 4 }],
    request: fakeRequest({}, (_url, options) => assert.equal(options.headers.Authorization, undefined)),
  })
  assert.equal(result.toString(), 'ID3fixture')
})
