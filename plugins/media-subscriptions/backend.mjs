import { defineServerPlugin } from '@cordiss/plugin-sdk/server'
import { createPublicHttpsRequest, parseDownloadUrl } from '../downloads/transport.js'
import { parseMediaFeed } from './feed.js'
import { setupMediaSources } from './sources.js'

const maxFeedBytes = 2 * 1024 ** 2
const refreshCooldown = 5_000

function settings(value = {}) {
  const { feedUrl = '', refreshMinutes = 15 } = value
  if (typeof feedUrl !== 'string' || feedUrl.length > 2048 ||
      !Number.isInteger(refreshMinutes) || refreshMinutes < 1 || refreshMinutes > 720) {
    throw new TypeError('Invalid media subscriptions settings')
  }
  const parsed = feedUrl ? parseDownloadUrl(feedUrl) : null
  if (parsed && parsed.protocol !== 'https:') throw new TypeError('Media feeds require HTTPS')
  return { feedUrl: parsed?.href ?? '', refreshMinutes }
}

export async function readMediaFeed(url, signal, open = createPublicHttpsRequest()) {
  if (url.protocol !== 'https:') throw new TypeError('Media feeds require HTTPS')
  const response = await open(url, signal)
  if (response.statusCode !== 200 ||
      (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity')) {
    response.destroy()
    throw new Error('Unable to read syndication feed')
  }
  const data = []
  let size = 0
  for await (const chunk of response) {
    size += chunk.length
    if (size > maxFeedBytes) throw new Error('Syndication feed exceeds the limit')
    data.push(chunk)
  }
  return parseMediaFeed(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(data)), url)
}

export default defineServerPlugin({
  id: 'media-subscriptions',
  actions: true,
  Config: {
    '~standard': {
      version: 1, vendor: 'cordiss-media-subscriptions',
      validate(input) {
        try { return { value: settings(input) } }
        catch { return { issues: [{ message: 'Enter a public HTTPS RSS or Atom URL and a valid refresh interval.' }] } }
      },
    },
  },
  setup(ctx, config) {
    setupMediaSources(ctx, config)
    const lifetime = new AbortController()
    ctx.effect(() => () => lifetime.abort())
    let snapshot
    let syncing
    let checkedAt = -Infinity
    let failed = false
    const empty = { items: [], syncedAt: null, truncated: false, label: '' }

    function sync(manual = false) {
      const now = performance.now()
      if (!syncing && now - checkedAt >= (manual ? refreshCooldown : config.refreshMinutes * 60_000)) {
        checkedAt = now
        const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(8_000)])
        syncing = readMediaFeed(new URL(config.feedUrl), signal).then(result => {
          snapshot = { ...result, syncedAt: new Date().toISOString() }
          failed = false
        }, () => { failed = true }).finally(() => { syncing = null })
      }
      return syncing
    }
    if (config.feedUrl) ctx.effect(() => {
      const interval = setInterval(() => { void sync() }, config.refreshMinutes * 60_000)
      interval.unref()
      return () => clearInterval(interval)
    })
    ctx.route('feed', { permission: 'storage:access' }, async (request, { principal }) => {
      if (principal?.kind !== 'user' || principal.credential?.kind !== 'session') return { phase: 'unavailable', ...empty }
      const canConfigure = new Set(principal.permissions).has('plugins:develop')
      if (!config.feedUrl) return { phase: 'unconfigured', canConfigure, ...empty }
      await sync(new URL(request.url, 'http://localhost').searchParams.get('refresh') === '1')
      return snapshot ? { phase: failed ? 'stale' : 'ready', ...snapshot } : { phase: 'unavailable', ...empty }
    })
  },
})
