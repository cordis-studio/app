import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createLocaleStore, localeStorageKey, localizeLabel, normalizeLabel,
} from '@cordiss/plugin-sdk/i18n'

test('uses persisted selection ahead of the first supported browser language', () => {
  const values = new Map([[localeStorageKey, 'en-GB']])
  const storage = {
    getItem: key => values.get(key),
    setItem: (key, value) => { values.set(key, value) },
  }
  const options = { storage, preferredLocales: ['ja-JP', 'zh-Hans-CN'] }
  const store = createLocaleStore(options)
  assert.equal(store.getSnapshot(), 'en')
  store.setLocale('zh_CN')
  assert.equal(values.get(localeStorageKey), 'zh-CN')
  assert.equal(createLocaleStore(options).getSnapshot(), 'zh-CN')

  values.set(localeStorageKey, 'malformed_tag')
  assert.equal(createLocaleStore({ storage, preferredLocales: ['fr-FR', 'en-GB'] }).getSnapshot(), 'en')
  assert.equal(createLocaleStore({ preferredLocales: ['fr-FR'] }).getSnapshot(), 'zh-CN')
  assert.equal(createLocaleStore({ fallbackLocale: 'en', preferredLocales: ['de-DE'] }).getSnapshot(), 'en')
})

test('keeps switching when storage is unavailable and only notifies on a changed locale', () => {
  const storage = {
    getItem() { throw new Error('unavailable') },
    setItem() { throw new Error('unavailable') },
  }
  const errors = []
  const store = createLocaleStore({ storage, onError: error => errors.push(error.message) })
  const received = []
  const unsubscribeError = store.subscribe(() => { throw new Error('listener error') })
  const unsubscribe = store.subscribe(() => received.push(store.getSnapshot()))
  store.setLocale('en-US')
  store.setLocale('en')
  store.setLocale('ja')
  unsubscribe()
  unsubscribeError()
  store.setLocale('zh-CN')
  assert.deepEqual(received, ['en'])
  assert.deepEqual(errors, ['listener error'])
  assert.equal(store.getSnapshot(), 'zh-CN')
})

test('isolates catalogs with the same keys and releases subscriptions and catalogs on disposal', () => {
  const store = createLocaleStore()
  const original = { 'zh-CN': { greeting: '你好，{name}', onlyChinese: '中文' }, en: { greeting: 'Hello, {name}' } }
  const alpha = store.mountScope('plugin:alpha', original)
  const beta = store.mountScope('plugin:beta', { 'zh-CN': { greeting: '乙' }, en: { greeting: 'B' } })
  const empty = store.mountScope('plugin:empty')
  original.en.greeting = 'Modified'
  assert.throws(() => store.mountScope('plugin:alpha'), /already mounted/)
  const received = []
  alpha.scope.subscribe(() => received.push(alpha.scope.getSnapshot()))
  beta.scope.subscribe(() => received.push(beta.scope.getSnapshot()))

  store.setLocale('en')
  assert.equal(alpha.scope.t('greeting', { name: 'Ada' }), 'Hello, Ada')
  assert.equal(alpha.scope.t('onlyChinese'), '中文')
  assert.equal(alpha.scope.t('missing', undefined, 'fallback label'), 'fallback label')
  assert.equal(beta.scope.t('greeting'), 'B')
  assert.equal(empty.scope.t('greeting'), 'greeting')

  alpha.dispose()
  assert.equal(store.getScope('plugin:alpha'), undefined)
  assert.equal(alpha.scope.t('greeting'), 'greeting')
  const replacement = store.mountScope('plugin:alpha', { 'zh-CN': { greeting: '重新挂载' } })
  alpha.dispose()
  store.setLocale('zh-CN')
  assert.equal(store.getScope('plugin:alpha'), replacement.scope)
  assert.equal(replacement.scope.t('greeting'), '重新挂载')
  assert.deepEqual(received, ['en', 'en', 'zh-CN'])
})

test('interpolates own primitive values once and uses the current locale for Intl', () => {
  const store = createLocaleStore()
  const { scope } = store.mountScope('host', { 'zh-CN': {
    message: '{name} {value} {missing} {constructor} {unsafe}',
  } })
  const values = { name: '<strong>{value}</strong> $$', value: false }
  Object.defineProperty(values, 'unsafe', {
    get() { throw new Error('must never run') },
  })
  assert.equal(scope.t('message', values), '<strong>{value}</strong> $$ false {missing} {constructor} {unsafe}')
  const date = new Date('2026-11-18T01:00:00Z')
  const dateOptions = { dateStyle: 'full', timeZone: 'UTC' }
  const numberOptions = { style: 'percent' }
  for (const locale of ['zh-CN', 'en']) {
    store.setLocale(locale)
    assert.equal(scope.formatNumber(0.42, numberOptions), new Intl.NumberFormat(locale, numberOptions).format(0.42))
    assert.equal(scope.formatDateTime(date, dateOptions), new Intl.DateTimeFormat(locale, dateOptions).format(date))
    assert.equal(scope.formatRelativeTime(-1, 'day'), new Intl.RelativeTimeFormat(locale).format(-1, 'day'))
  }
})

test('supports literal contribution labels and localizes descriptors using their own scope', () => {
  const store = createLocaleStore()
  const { scope } = store.mountScope('plugin:alpha', { 'zh-CN': { title: '标题' } })
  const label = { key: 'title', fallback: 'Title' }
  const normalized = normalizeLabel(label)
  label.fallback = 'Modified'
  assert.equal(localizeLabel(scope, normalized), '标题')
  assert.equal(localizeLabel(undefined, normalized), 'Title')
  assert.equal(localizeLabel(scope, normalizeLabel('Literal')), 'Literal')
  assert.throws(() => normalizeLabel({ key: 'title' }), /contribution label/)
})
