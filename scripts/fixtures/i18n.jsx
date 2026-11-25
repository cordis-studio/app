import React, { useState, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { createLocaleStore } from '@cordiss/plugin-sdk/i18n'
import { createBrowserHost } from '../../web/src/runtime.js'

const localeStore = createLocaleStore({ locale: 'zh-CN' })
const host = await createBrowserHost({ localeStore })
const scopes = new Map()
const subscriptions = new Set()
let alphaNotifications = 0

function plugin(id, messages) {
  return {
    name: id,
    inject: ['platformI18n'],
    messages,
    apply(ctx) {
      const scope = ctx.platformI18n.scope()
      scopes.set(id, scope)
      if (id === 'alpha') {
        // The scope must release even a consumer that forgot to unsubscribe.
        scope.subscribe(() => {
          alphaNotifications += 1
          for (const notify of subscriptions) notify()
        })
      }
    },
  }
}

const alpha = plugin('alpha', {
  'zh-CN': { message: '甲 {name}', fallback: '仅甲回退' },
  en: { message: 'Alpha {name}' },
})
let stopAlpha = await host.mountPlugin('alpha', alpha)
await host.mountPlugin('beta', plugin('beta', {
  'zh-CN': { message: '乙' },
  en: { message: 'Beta' },
}))
await host.mountPlugin('missing', plugin('missing'))

function subscribeNotifications(notify) {
  subscriptions.add(notify)
  return () => subscriptions.delete(notify)
}

function LocalizedMessage({ id, scope }) {
  useSyncExternalStore(scope.subscribe, scope.getSnapshot)
  return <>
    <output aria-label={`${id} message`}>{scope.t('message', { name: '<b>测试</b>' })}</output>
    {id === 'alpha' && <>
      <output aria-label="alpha fallback">{scope.t('fallback')}</output>
      <output aria-label="alpha number">{scope.formatNumber(1_234.5)}</output>
      <output aria-label="alpha date">{scope.formatDateTime(Date.UTC(2026, 10, 18), { dateStyle: 'long', timeZone: 'UTC' })}</output>
      <output aria-label="alpha relative time">{scope.formatRelativeTime(-1, 'day', { numeric: 'auto' })}</output>
    </>}
  </>
}

function Fixture() {
  const locale = useSyncExternalStore(localeStore.subscribe, localeStore.getSnapshot)
  const count = useSyncExternalStore(subscribeNotifications, () => alphaNotifications)
  const [alphaScope, setAlphaScope] = useState(scopes.get('alpha'))
  const missing = scopes.get('missing')

  async function unmount() {
    const previous = alphaScope
    await stopAlpha()
    if (previous.t('message', {}, 'Unmounted') !== 'Unmounted') {
      throw new Error('Unmounted scope retained its messages')
    }
    setAlphaScope(null)
  }

  async function remount() {
    stopAlpha = await host.mountPlugin('alpha', alpha)
    setAlphaScope(scopes.get('alpha'))
  }

  return <main>
    <select aria-label="Language" value={locale} onChange={event => localeStore.setLocale(event.currentTarget.value)}>
      <option value="zh-CN">简体中文</option>
      <option value="en">English</option>
    </select>
    {alphaScope ? <button onClick={unmount}>Unmount alpha</button> : <button onClick={remount}>Mount alpha</button>}
    {alphaScope ? <LocalizedMessage id="alpha" scope={alphaScope} /> : <output>Unmounted</output>}
    <LocalizedMessage id="beta" scope={scopes.get('beta')} />
    <output aria-label="missing catalog">{missing.t('message', {}, 'Default label')}</output>
    <output aria-label="alpha notifications">{count}</output>
  </main>
}

createRoot(document.getElementById('root')).render(<Fixture />)
