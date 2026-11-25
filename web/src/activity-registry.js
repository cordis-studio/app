import { FiberState, Service } from 'cordis'
import { localizeLabel, normalizeLabel } from '@cordiss/plugin-sdk/i18n'

const entryId = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const componentTypes = new Set([Symbol.for('react.forward_ref'), Symbol.for('react.memo')])

export function createActivityRegistry(pluginScope, localeStore) {
  const entries = new Map()
  const subscribers = new Set()
  let snapshot = []

  function publish() {
    const next = [...entries.values()]
      .filter(entry => entry.fiber.state === FiberState.ACTIVE)
      .map(entry => {
        const { action, record } = entry
        const label = localizeLabel(record.i18n, action.label)
        if (entry.projected?.label !== label) entry.projected = { ...action, label }
        return entry.projected
      })
    if (next.length === snapshot.length && next.every((entry, index) => entry === snapshot[index])) return
    snapshot = next
    for (const subscriber of subscribers) subscriber()
  }

  class Activity extends Service {
    constructor(ctx) {
      super(ctx, 'platformActivity')
      this.getSnapshot = () => snapshot
      this.subscribe = subscriber => {
        subscribers.add(subscriber)
        return () => subscribers.delete(subscriber)
      }
      ctx.effect(() => localeStore.subscribe(publish), 'activity locale subscription')
    }

    registerFooterEntry({ id, label, icon, href, onActivate }) {
      const ctx = this.ctx
      const record = ctx[pluginScope]
      const validIcon = icon === undefined || typeof icon === 'function' || componentTypes.has(icon?.$$typeof)
      if (!record || typeof id !== 'string' || !entryId.test(id) || !validIcon || typeof onActivate !== 'function' ||
          (href !== undefined && !/^#\/[a-z0-9-]+(?:\/[a-z0-9-]+)*$/.test(href))) {
        throw new Error('Invalid activity bar footer entry')
      }
      const key = `${record.id}/${id}`
      const action = { key, label: normalizeLabel(label), icon, href, onActivate }
      ctx.effect(() => {
        if (entries.has(key)) throw new Error(`Activity bar footer entry already registered: ${key}`)
        entries.set(key, { fiber: ctx.fiber, record, action })
        return () => {
          entries.delete(key)
          publish()
        }
      }, `activity bar footer: ${key}`)
    }
  }

  return { Component: Activity, publish }
}
