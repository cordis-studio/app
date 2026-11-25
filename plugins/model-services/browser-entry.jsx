import { defineBrowserPlugin, useBrowserI18n } from '@cordiss/plugin-sdk/browser'
import * as React from '@cordiss/plugin-sdk/react'
import * as ui from '@cordiss/plugin-sdk/ui'
import { createModelServicesPage, modelServicesMessages } from './browser.jsx'
import { createGatewayPages, gatewayMessages } from './gateway.jsx'
import { managementMessages } from './gateway-management.jsx'
import * as icons from './icons.jsx'

const { useCallback, useEffect, useRef, useState } = React
const loading = Object.freeze({ phase: 'loading' })

function useModelResource(read, interval, { keepLastValue = false, timeoutMs = 5000 } = {}) {
  const [snapshot, publish] = useState(null)
  const trigger = useRef(null)
  const refresh = useCallback(() => trigger.current?.(), [])
  useEffect(() => {
    if (!read) return
    let stopped = false
    let inFlight
    let next
    let value
    let signature
    let pending = false
    const visible = () => !document.hidden && navigator.onLine !== false
    async function load() {
      if (stopped || !visible()) return
      if (inFlight) {
        pending = true
        return
      }
      clearTimeout(next)
      const current = new AbortController()
      inFlight = current
      try {
        const signal = AbortSignal.any([current.signal, AbortSignal.timeout(timeoutMs)])
        const result = await read(signal)
        if (stopped || inFlight !== current) return
        const revision = JSON.stringify(result)
        value = keepLastValue ? result : undefined
        if (signature !== revision) {
          signature = revision
          publish({ read, state: { phase: 'ready', value: result } })
        }
      } catch (error) {
        if (stopped || inFlight !== current) return
        signature = undefined
        if ([401, 403, 404].includes(error?.status) || ['not_found', 'authorization', 'credentials'].includes(error?.code)) value = undefined
        publish({ read, state: { phase: 'unavailable', value, code: error?.code } })
      } finally {
        if (!stopped && inFlight === current) {
          inFlight = undefined
          next = setTimeout(load, pending ? 0 : interval)
          pending = false
        }
      }
    }
    function visibility() {
      if (visible()) load()
      else {
        clearTimeout(next)
        inFlight?.abort()
        inFlight = undefined
      }
    }
    trigger.current = load
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('focus', visibility)
    window.addEventListener('online', visibility)
    window.addEventListener('offline', visibility)
    load()
    return () => {
      stopped = true
      clearTimeout(next)
      inFlight?.abort()
      trigger.current = null
      document.removeEventListener('visibilitychange', visibility)
      window.removeEventListener('focus', visibility)
      window.removeEventListener('online', visibility)
      window.removeEventListener('offline', visibility)
    }
  }, [read, interval, keepLastValue, timeoutMs])
  return { state: read && snapshot?.read === read ? snapshot.state : loading, refresh }
}

export default defineBrowserPlugin({
  name: 'model-services',
  inject: ['platformBrowser', 'platformI18n'],
  messages: {
    'zh-CN': { ...modelServicesMessages['zh-CN'], ...gatewayMessages['zh-CN'], ...managementMessages['zh-CN'] },
    en: { ...modelServicesMessages.en, ...gatewayMessages.en, ...managementMessages.en },
  },
  apply(ctx) {
    const scope = ctx.platformI18n.scope()
    const useTranslation = () => useBrowserI18n(scope)
    const page = createModelServicesPage({
      React, ui, icons, useTranslation, useRevalidatedResource: useModelResource,
    })
    const gateway = createGatewayPages({ React, ui, icons, useTranslation, useRevalidatedResource: useModelResource, LocalModelPage: page })
    const proxyView = view => function ProxyView() { return <gateway.ProxyManagement view={view} /> }
    const title = { key: 'title', fallback: '模型服务' }
    function Container({ children }) { return children ?? <gateway.Overview /> }
    ctx.platformBrowser.container({ id: 'models', path: '', title, icon: icons.BrainCircuit, component: Container, permissions: ['device:read'] })
    ctx.platformBrowser.menu({ id: 'models', route: 'models', label: title, icon: icons.BrainCircuit })
    for (const [id, key, fallback, icon, component, groupKey, groupFallback] of [
      ['overview', 'gatewayOverview', '网关概览', icons.LayoutGrid, gateway.Overview, 'navGroupInternal', '平台内部'],
      ['upstreams', 'gatewayUpstreams', '上游服务', icons.Server, gateway.Upstreams, 'navGroupInternal', '平台内部'],
      ['scopes', 'gatewayScopes', '模型集合', icons.Layers, gateway.Scopes, 'navGroupInternal', '平台内部'],
      ['accounts', 'gatewayAccounts', '用户额度', icons.Gauge, gateway.Accounts, 'navGroupExternal', '对外提供'],
      ['group-quotas', 'gatewayGroupQuotas', '用户组额度', icons.Users, gateway.GroupQuotas, 'navGroupExternal', '对外提供'],
      ['keys', 'gatewayKeys', '访问密钥', icons.KeyRound, gateway.Keys, 'navGroupExternal', '对外提供'],
      ['usage', 'gatewayUsage', '使用记录', icons.Chart, gateway.Usage, 'navGroupExternal', '对外提供'],
      ['proxy-accounts', 'proxyAccountsNav', '代理账号', icons.Users, proxyView('accounts'), 'navGroupSubscription', '订阅代理'],
      ['proxy-config', 'proxyConfigNav', '代理配置', icons.Settings, proxyView('config'), 'navGroupSubscription', '订阅代理'],
      ['proxy-extensions', 'proxyExtensionsNav', '代理扩展', icons.Puzzle, proxyView('extensions'), 'navGroupSubscription', '订阅代理'],
      ['proxy-runtime', 'proxyRuntimeNav', '代理运行', icons.Activity, proxyView('runtime'), 'navGroupSubscription', '订阅代理'],
      ['proxy-operations', 'proxyOperationsNav', '代理操作', icons.Terminal, proxyView('all'), 'navGroupSubscription', '订阅代理'],
      ['local', 'gatewayLocal', '本机模型', icons.Cpu, page, 'navGroupLocal', '本机'],
    ]) {
      const label = { key, fallback }
      ctx.platformBrowser.route({ id, path: id, title: label, icon, component, permissions: ['device:read'] })
      if (!id.startsWith('proxy-') && id !== 'local' && id !== 'keys') ctx.platformBrowser.menu({ id, route: id, parent: 'models', label, icon,
        group: { key: groupKey, fallback: groupFallback }, ...(id === 'overview' && { isDefault: true }) })
    }
  },
})
