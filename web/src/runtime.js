import { Context, FiberState, Service } from 'cordis'
import { createBrowserI18n } from '@cordiss/plugin-sdk/host/i18n'
import { createLocaleStore, localizeLabel, normalizeLabel } from '@cordiss/plugin-sdk/i18n'
import { createActivityRegistry } from './activity-registry.js'

const pluginScope = Symbol('pluginScope')
const segment = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const loading = { phase: 'loading' }
const error = { phase: 'error' }
const refreshInterval = 30_000
const refreshDelay = 100

function sameState(first, second) {
  return first.phase === second.phase && Object.is(first.value, second.value)
}

function readStatus(payload) {
  if (payload?.status !== 'ok') throw new Error('Invalid platform status response')
}

export async function createBrowserHost({ localeStore = createLocaleStore() } = {}) {
  const context = new Context()
  const i18n = createBrowserI18n(pluginScope, localeStore)
  const activity = createActivityRegistry(pluginScope, localeStore)
  const plugins = new Map()
  const subscribers = new Set()
  let online = navigator.onLine
  let status = online ? loading : error
  let scheduled
  let request
  let refreshAfterRequest = false
  let snapshot

  function publish() {
    const entries = [...plugins.values()]
      .filter(plugin => plugin.fiber.state === FiberState.ACTIVE)
      .map(({ id, label, sidebar, state, record }) => ({
        id, label: localizeLabel(record.i18n, label), sidebar, ...state,
      }))

    if (snapshot && snapshot.online === online && sameState(snapshot.status, status) &&
        snapshot.plugins.length === entries.length && entries.every((entry, index) => {
          const previous = snapshot.plugins[index]
          return entry.id === previous.id && entry.label === previous.label &&
            entry.sidebar === previous.sidebar && sameState(entry, previous)
        })) return

    snapshot = {
      online,
      status,
      plugins: entries,
    }
    for (const subscriber of subscribers) subscriber()
  }

  function cancelScheduledRefresh() {
    clearTimeout(scheduled)
    scheduled = undefined
  }

  function scheduleRefresh() {
    if (scheduled !== undefined || request || !online || document.hidden) return
    scheduled = setTimeout(() => {
      scheduled = undefined
      if (!document.hidden) void refresh()
    }, refreshDelay)
  }

  function syncNetwork() {
    if (online === navigator.onLine) return
    online = navigator.onLine
    if (online) {
      publish()
      void refresh()
      return
    }

    cancelScheduledRefresh()
    request?.abort()
    request = undefined
    refreshAfterRequest = false
    status = error
    for (const plugin of plugins.values()) plugin.state = error
    publish()
  }

  async function refresh() {
    if (request || !online) return
    cancelScheduledRefresh()

    const controller = new AbortController()
    request = controller
    const timeout = setTimeout(() => controller.abort(), 5000)
    const active = [...plugins.values()].filter(plugin => plugin.fiber.state === FiberState.ACTIVE)

    async function load(path, read, save, plugin) {
      const isCurrent = () => request === controller &&
        (!plugin || (plugins.get(plugin.id) === plugin && plugin.fiber.state === FiberState.ACTIVE))
      let state
      try {
        const response = await fetch(path, { signal: controller.signal, cache: 'no-store' })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const payload = await response.json()
        if (!isCurrent()) return
        state = { phase: 'ready', value: read(payload) }
      } catch {
        state = error
      }
      if (isCurrent()) {
        save(state)
        publish()
      }
    }

    try {
      await Promise.all([
        load('/v1/status', readStatus, state => { status = state }),
        ...active.map(plugin => load(plugin.path, plugin.read, state => { plugin.state = state }, plugin)),
      ])
    } finally {
      clearTimeout(timeout)
      if (request === controller) {
        request = undefined
        if (refreshAfterRequest) {
          refreshAfterRequest = false
          scheduleRefresh()
        }
      }
    }
  }

  class Dashboard extends Service {
    constructor(ctx) {
      super(ctx, 'platformDashboard')
      this.getSnapshot = () => snapshot
      this.subscribe = subscriber => {
        subscribers.add(subscriber)
        return () => subscribers.delete(subscriber)
      }
      ctx.effect(() => localeStore.subscribe(publish), 'dashboard locale subscription')
      ctx.effect(() => {
        const interval = setInterval(scheduleRefresh, refreshInterval)
        window.addEventListener('online', syncNetwork)
        window.addEventListener('offline', syncNetwork)
        window.addEventListener('focus', scheduleRefresh)
        document.addEventListener('visibilitychange', scheduleRefresh)
        return () => {
          clearInterval(interval)
          cancelScheduledRefresh()
          window.removeEventListener('online', syncNetwork)
          window.removeEventListener('offline', syncNetwork)
          window.removeEventListener('focus', scheduleRefresh)
          document.removeEventListener('visibilitychange', scheduleRefresh)
          request?.abort()
          request = undefined
        }
      })
    }

    register({ label, endpoint, read, sidebar = false }) {
      const ctx = this.ctx
      const record = ctx[pluginScope]
      if (!record ||
          typeof endpoint !== 'string' || !segment.test(endpoint) ||
          typeof read !== 'function' || typeof sidebar !== 'boolean') {
        throw new Error('Invalid scoped dashboard contribution')
      }
      const { id } = record
      const contributionLabel = normalizeLabel(label)
      ctx.effect(() => {
        if (plugins.has(id)) throw new Error(`Dashboard contribution already registered: ${id}`)
        plugins.set(id, {
          id,
          label: contributionLabel,
          record,
          sidebar,
          path: `/v1/plugins/${id}/${endpoint}`,
          read,
          fiber: ctx.fiber,
          state: online ? loading : error,
        })
        return () => {
          plugins.delete(id)
          publish()
        }
      }, `dashboard contribution: ${id}`)
    }
  }

  await context.use(Dashboard)
  await context.use(activity.Component)
  await context.use(i18n.Component)
  publish()
  scheduleRefresh()

  return {
    i18n: localeStore,
    dashboard: context.get('platformDashboard'),
    activity: context.get('platformActivity'),
    async mountPlugin(id, component) {
      if (typeof id !== 'string' || !segment.test(id)) throw new Error('Invalid browser plugin ID')
      const owner = i18n.mount(context, { id }, component)
      try {
        await owner
        if (owner.state !== FiberState.ACTIVE) throw new Error(`Browser plugin is not active: ${id}`)
      } catch (error) {
        await owner.dispose()
        throw error
      }
      activity.publish()
      publish()
      if (plugins.get(id)?.state === loading && request) refreshAfterRequest = true
      else scheduleRefresh()
      return () => owner.dispose()
    },
    dispose: () => context.fiber.dispose(),
  }
}
