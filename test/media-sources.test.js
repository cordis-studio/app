import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { mountServerPlugin } from '@cordiss/plugin-sdk/host/server'
import { createHost } from '../src/host.js'
import { openPluginState } from '../src/plugin-state.js'
import backend from '../plugins/media-subscriptions/backend.mjs'

const manifest = JSON.parse(await readFile(new URL('../plugins/media-subscriptions/cordiss.plugin.json', import.meta.url), 'utf8'))
const token = 'fixture-private-server-token'
const password = 'fixture-private-password'
const movie = Buffer.from('0123456789')

async function fixture(t, { oldHost = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'cordiss-media-sources-'))
  const upstream = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost')
    if (req.method === 'POST' && url.pathname === '/Users/AuthenticateByName') {
      let body = ''; for await (const chunk of req) body += chunk
      const input = JSON.parse(body)
      if (input.Username !== 'alice' || input.Pw !== password) { res.writeHead(401); res.end(); return }
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ AccessToken: token, User: { Id: 'user-1' } })); return
    }
    if (url.pathname === '/api/v1/search/videos') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ total: 1, data: [{ uuid: 'video-1', name: 'Local PeerTube',
        url: `http://127.0.0.1:${upstream.address().port}/videos/watch/video-1` }] })); return
    }
    if (req.headers['x-emby-token'] !== token) { res.writeHead(401); res.end(); return }
    if (url.pathname === '/Users/user-1/Items') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ TotalRecordCount: 1, Items: [{ Id: 'movie-1', Name: 'Fixture movie', MediaType: 'Video' }] })); return
    }
    if (url.pathname === '/Videos/movie-1/stream') {
      if (req.headers.range === 'bytes=0-3') {
        res.writeHead(206, { 'Content-Type': 'video/mp4', 'Content-Length': '4', 'Content-Range': 'bytes 0-3/10', 'Accept-Ranges': 'bytes' }); res.end(movie.subarray(0, 4))
      } else { res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(movie.length) }); res.end(movie) }
      return
    }
    res.writeHead(404); res.end()
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const mediaOrigin = `http://127.0.0.1:${upstream.address().port}`
  const state = await openPluginState(dir)
  const host = await createHost({ pluginState: state })
  const identities = {
    alice: { id: 'alice', kind: 'user', credential: { kind: 'session' }, permissions: ['storage:access', 'plugins:develop'] },
    bob: { id: 'bob', kind: 'user', credential: { kind: 'session' }, permissions: ['storage:access'] },
  }
  await host.context.use(ctx => {
    ctx.provide('platformAuthenticate', ({ request }) => identities[request.headers.cookie?.replace('session=', '')] ?? null)
    ctx.provide('platformAuthorize', ({ principal, permission }) => principal.permissions.includes(permission))
  })
  const address = await host.listen(0)
  const root = `http://127.0.0.1:${address.port}`
  host.installActionRoutes({ browserOrigin: root })
  const runtimeHost = oldHost ? { ...host, respond(status, body, headers = {}) {
    if (Object.keys(headers).some(name => !['content-type', 'www-authenticate', 'retry-after'].includes(name.toLowerCase()))) throw new TypeError('Unsafe response header')
    return host.respond(status, body, headers)
  } } : host
  const stop = await mountServerPlugin(runtimeHost, manifest, backend, { grants: ['storage:access'], config: { feedUrl: '', refreshMinutes: 15 } })
  t.after(async () => { await stop().catch(() => {}); await host.close(); state.close(); await new Promise(resolve => upstream.close(resolve)); await rm(dir, { recursive: true, force: true }) })
  const request = (path, who = 'alice', options = {}) => fetch(root + path, { ...options,
    headers: { cookie: `session=${who}`, ...options.headers } })
  const action = (name, input, who = 'alice', origin = root) => request('/v1/actions/media-subscriptions.' + name, who, {
    method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ input }),
  })
  return { action, request, host, mediaOrigin, dir, state }
}

const addInput = (type, label, fields = [], shared = false) => ({ type, label, fields, shared, enabled: true })
const field = (name, value) => ({ name, value })

test('sources support multiple connections, account isolation, sharing, encryption, and ranged server playback', async t => {
  const f = await fixture(t)
  for (let i = 0; i < 5; i++) {
    const response = await f.action('source-save', addInput('bilibili', `Video ${i}`))
    assert.equal(response.status, 200)
  }
  const login = await f.action('source-save', addInput('emby', 'Shared fixture', [field('url', f.mediaOrigin), field('username', 'alice'), field('password', password)], true))
  assert.equal(login.status, 200)
  const { id } = (await login.json()).result
  const alice = await (await f.request('/v1/plugins/media-subscriptions/sources')).json()
  const bob = await (await f.request('/v1/plugins/media-subscriptions/sources', 'bob')).json()
  assert.equal(alice.sources.length, 6)
  assert.equal(bob.sources.length, 1)
  assert.equal(bob.sources[0].id, id)
  assert.equal(bob.sources[0].fields, undefined)
  assert.equal(JSON.stringify(alice).includes(password), false)
  assert.equal(JSON.stringify(alice).includes(token), false)
  assert.equal((await f.action('source-remove', { id }, 'bob')).status, 404)
  assert.equal((await f.action('source-remove', { id }, 'alice', 'http://another.invalid')).status, 403)
  const forbiddenLocal = await f.action('source-save', addInput('rss', 'Private network', [field('url', f.mediaOrigin + '/feed')]), 'bob')
  assert.equal(forbiddenLocal.status, 503)
  const edit = await f.action('source-save', { id, ...addInput('emby', 'Shared fixture updated',
    [field('url', f.mediaOrigin), field('username', 'alice'), field('password', '')], true) })
  assert.equal(edit.status, 200, 'An empty password keeps the existing server credential')
  const search = await (await f.request(`/v1/plugins/media-subscriptions/search?source=${id}&q=Fixture`)).json()
  const item = search.sources[0].items[0]
  assert.equal(item.title, 'Fixture movie')
  assert.ok(item.playback.url.startsWith('/v1/plugins/media-subscriptions/stream/'))
  assert.equal(JSON.stringify(search).includes(token), false)
  const stream = await f.request(item.playback.url, 'bob', { headers: { range: 'bytes=0-3' } })
  assert.equal(stream.status, 206)
  assert.equal(stream.headers.get('content-range'), 'bytes 0-3/10')
  assert.equal(stream.headers.get('accept-ranges'), 'bytes')
  assert.equal(await stream.text(), '0123')
  assert.equal((await f.request(item.playback.url, 'nobody')).status, 401)
  const db = await readFile(join(f.dir, 'plugin-state', 'state.sqlite'))
  assert.equal(db.includes(Buffer.from(password)), false)
  assert.equal(db.includes(Buffer.from(token)), false)
  assert.equal((await f.action('source-remove', { id })).status, 200)
  assert.equal((await f.request(item.playback.url, 'bob')).status, 404)
})

test('older hosts play a whole server stream without forwarding unsupported range headers', async t => {
  const f = await fixture(t, { oldHost: true })
  const response = await f.action('source-save', addInput('jellyfin', 'Old host',
    [field('url', f.mediaOrigin), field('username', 'alice'), field('password', password)]))
  const { id } = (await response.json()).result
  const search = await (await f.request(`/v1/plugins/media-subscriptions/search?source=${id}`)).json()
  const stream = await f.request(search.sources[0].items[0].playback.url, 'alice', { headers: { range: 'bytes=0-3' } })
  assert.equal(stream.status, 200)
  assert.equal(stream.headers.get('content-range'), null)
  assert.equal(await stream.text(), '0123456789')
})

test('an administrator can play an explicitly configured local PeerTube server', async t => {
  const f = await fixture(t)
  const response = await f.action('source-save', addInput('peertube', 'Local videos', [field('url', f.mediaOrigin)]))
  const { id } = (await response.json()).result
  const search = await (await f.request(`/v1/plugins/media-subscriptions/search?source=${id}&q=local`)).json()
  assert.equal(search.sources[0].items[0].playback.url, `${f.mediaOrigin}/videos/embed/video-1`)
})

test('a dependent plugin registers and removes a media source adapter through the public service', async t => {
  const f = await fixture(t)
  const extension = { id: 'media-fixture', version: '1.0.0', sdkVersion: '1.0.0', entries: { backend: 'backend.mjs' },
    permissions: [], requires: { 'media-sources': '1.0.0' } }
  const stop = await mountServerPlugin(f.host, extension, { id: 'media-fixture', setup(ctx) {
    const registry = ctx.service('media-sources')
    ctx.effect(() => registry.register({ type: 'fixture', title: 'Fixture', fields: [],
      prepare: () => ({ fields: {}, secret: {} }), search: async () => ({ items: [{ id: 'one', title: 'Extension video', kind: 'video',
        playback: { mode: 'embed', url: 'https://media.example.org/video' } }], more: false }) }))
  } }, { grants: [] })
  const before = await (await f.request('/v1/plugins/media-subscriptions/sources')).json()
  assert.ok(before.types.some(type => type.type === 'fixture'))
  const created = await f.action('source-save', addInput('fixture', 'Extension'))
  assert.equal(created.status, 200)
  const { id } = (await created.json()).result
  const found = await (await f.request(`/v1/plugins/media-subscriptions/search?source=${id}`)).json()
  assert.equal(found.sources[0].items[0].title, 'Extension video')
  await stop()
  const after = await (await f.request('/v1/plugins/media-subscriptions/sources')).json()
  assert.ok(!after.types.some(type => type.type === 'fixture'))
  assert.ok(after.sources.some(source => source.id === id))
  const unavailable = await (await f.request(`/v1/plugins/media-subscriptions/search?source=${id}`)).json()
  assert.equal(unavailable.sources[0].error, 'unavailable')
})
