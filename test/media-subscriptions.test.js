import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'
import { createHash } from 'node:crypto'
import backend, { readMediaFeed } from '../plugins/media-subscriptions/backend.mjs'
import { parseMediaFeed } from '../plugins/media-subscriptions/feed.js'
import { createMediaSourceRegistry } from '../plugins/media-subscriptions/registry.js'
import { registerBuiltinMediaAdapters } from '../plugins/media-subscriptions/adapters.js'

const address = new URL('https://feeds.cordis-workspace.net/shows/index.xml')
const audio = 'https://feeds.cordis-workspace.net/shows/download.mp3'
const rss = `<rss version="2.0"><channel><title>Daily audio</title>
  <item><title>News &amp; audio</title><pubDate>Thu, 19 Nov 2026 12:00:00 GMT</pubDate>
    <enclosure url="download.mp3" type="audio/mpeg" length="1024"/>
    <enclosure url="archive.zip" type="application/zip" length="120"/>
    <enclosure url="http://feeds.cordis-workspace.net/plain.mp3" type="audio/mpeg"/>
  </item><item><title>Duplicate</title><enclosure url="download.mp3" type="audio/mpeg"/></item>
  </channel></rss>`

test('parse RSS and Atom media enclosures, including relative paths, deduplication and MIME filtering', () => {
  assert.deepEqual(parseMediaFeed(rss, address), {
    label: 'Daily audio', truncated: false,
    items: [{
      id: createHash('sha256').update(audio).digest('hex'), url: audio, kind: 'audio', size: 1024,
      title: 'News & audio', publishedAt: '2026-11-19T12:00:00.000Z',
    }, {
      id: createHash('sha256').update('http://feeds.cordis-workspace.net/plain.mp3').digest('hex'),
      url: 'http://feeds.cordis-workspace.net/plain.mp3', kind: 'audio', size: null,
      title: 'News & audio', publishedAt: '2026-11-19T12:00:00.000Z',
    }],
  })
  const atom = '<feed xmlns="http://www.w3.org/2005/Atom"><title>Videos</title>' +
    '<entry><title>A film</title><link rel="enclosure" type="video/mp4" href="../movie.mp4"/></entry></feed>'
  assert.deepEqual(parseMediaFeed(atom, address).items.map(({ kind, url }) => ({ kind, url })), [
    { kind: 'video', url: 'https://feeds.cordis-workspace.net/movie.mp4' },
  ])
  assert.throws(() => parseMediaFeed('<!DOCTYPE rss>' + rss, address), /Invalid syndication feed/)
})

test('require explicit public HTTPS feeds and bound the response even when Content-Length is absent', async () => {
  const validate = backend.Config['~standard'].validate
  assert.deepEqual(validate({}), { value: { feedUrl: '', refreshMinutes: 15 } })
  assert.ok(validate({ feedUrl: 'https://localhost/feeds' }).issues)
  assert.ok(validate({ feedUrl: 'http://feeds.cordis-workspace.net/feeds' }).issues)
  assert.ok(validate({ feedUrl: 'https://name:secret@feeds.cordis-workspace.net/' }).issues)
  const signal = new AbortController().signal
  const response = (text, statusCode = 200) => Object.assign(Readable.from([Buffer.from(text)]), { statusCode, headers: {} })
  assert.equal((await readMediaFeed(address, signal, () => response(rss))).items.length, 2)
  await assert.rejects(readMediaFeed(new URL('http://feeds.cordis-workspace.net/feed'), signal, () => response(rss)), /require HTTPS/)
  await assert.rejects(readMediaFeed(address, signal, () => response('', 301)), /Unable to read/)
  await assert.rejects(readMediaFeed(address, signal, () => response(' '.repeat(2 * 1024 ** 2 + 1))), /exceeds the limit/)
})

test('Bilibili video links and BV IDs use the official player without relying on search', async () => {
  const registry = createMediaSourceRegistry()
  registerBuiltinMediaAdapters(registry)
  const adapter = registry.get('bilibili')
  for (const query of ['BV1B7411m7LV', 'https://www.bilibili.com/video/BV1B7411m7LV/', 'https://b23.tv/BV1B7411m7LV']) {
    const result = await adapter.search({ query, page: 1, signal: AbortSignal.timeout(1000) })
    assert.equal(result.items[0].playback.url, 'https://player.bilibili.com/player.html?bvid=BV1B7411m7LV')
  }
  const multipart = await adapter.search({ query: 'https://www.bilibili.com/video/BV1B7411m7LV/?p=3', page: 1, signal: AbortSignal.timeout(1000) })
  assert.equal(multipart.items[0].playback.url, 'https://player.bilibili.com/player.html?bvid=BV1B7411m7LV&p=3')
})
