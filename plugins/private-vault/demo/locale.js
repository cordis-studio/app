import { createContext, createElement, useContext, useEffect, useSyncExternalStore } from 'react'

const defaultLocale = 'zh-CN'
const runtime = createContext(null)
const sharedMessages = {
  'zh-CN': {
    'file.upload': '上传',
    'file.uploadLabel': '上传文件',
    'file.empty': '没有文件',
    'file.list': '文件',
    'file.download': '下载',
    'file.delete': '删除',
    'file.deleteConfirmation': '删除文件？',
    'ui.cancel': '取消',
  },
  en: {
    'file.upload': 'Upload',
    'file.uploadLabel': 'Upload file',
    'file.empty': 'No files',
    'file.list': 'Files',
    'file.download': 'Download',
    'file.delete': 'Delete',
    'file.deleteConfirmation': 'Delete file?',
    'ui.cancel': 'Cancel',
  },
}

export function createDemoLocale(pluginMessages) {
  let locale = defaultLocale
  const listeners = new Set()

  function createScope(catalogs) {
    return Object.freeze({
      getSnapshot: () => locale,
      subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      t(key) {
        const catalog = catalogs[locale]
        if (!Object.hasOwn(catalog, key)) throw new Error('Unknown demo message key')
        return catalog[key]
      },
      formatNumber(value, options) {
        return new Intl.NumberFormat(locale, options).format(value)
      },
      formatDateTime(value, options) {
        return new Intl.DateTimeFormat(locale, options).format(value)
      },
    })
  }

  return Object.freeze({
    pluginScope: createScope(pluginMessages),
    hostScope: createScope(sharedMessages),
    setLocale(next) {
      if (!Object.hasOwn(sharedMessages, next) || locale === next) return
      locale = next
      for (const listener of listeners) listener()
    },
  })
}

export function useTranslation() {
  const scope = useContext(runtime)
  const locale = useSyncExternalStore(scope.subscribe, scope.getSnapshot, scope.getSnapshot)
  return { ...scope, locale }
}

export function DemoLocale({ controller, children }) {
  const { hostScope, pluginScope } = controller
  const locale = useSyncExternalStore(hostScope.subscribe, hostScope.getSnapshot, hostScope.getSnapshot)

  useEffect(() => {
    if (!new URLSearchParams(window.location.search).has('test-locale')) return
    function changeLocale(event) {
      controller.setLocale(event.detail)
    }
    window.addEventListener('vault-demo-locale', changeLocale)
    return () => window.removeEventListener('vault-demo-locale', changeLocale)
  }, [controller])

  useEffect(() => {
    document.documentElement.lang = locale
    document.title = pluginScope.t('vault.title')
  }, [locale, pluginScope])

  return createElement(runtime.Provider, { value: hostScope }, children)
}
