import { defineBrowserPlugin, useBrowserI18n } from '@cordiss/plugin-sdk/browser'
import { createElement as h, useEffect, useState } from '@cordiss/plugin-sdk/react'

const messages = {
  'zh-CN': {
    title: '系统负载', one: '1 分钟', five: '5 分钟', fifteen: '15 分钟',
    loading: '加载中', unavailable: '暂不可用', unsupported: '当前系统不支持负载平均值',
  },
  en: {
    title: 'System load', one: '1 minute', five: '5 minutes', fifteen: '15 minutes',
    loading: 'Loading', unavailable: 'Unavailable', unsupported: 'Load averages are unavailable on this system',
  },
}

export default defineBrowserPlugin({
  name: 'system-load-widget',
  inject: ['platformBrowser', 'platformI18n'],
  messages,
  apply(ctx) {
    const scope = ctx.platformI18n.scope()

    function SystemLoad({ viewport }) {
      const { t, formatNumber } = useBrowserI18n(scope)
      const [state, setState] = useState({ phase: 'loading' })
      const compact = viewport?.width > 0 && viewport.width < 260 || viewport?.height > 0 && viewport.height < 120
      useEffect(() => {
        let request
        let disposed = false
        async function refresh() {
          if (request) return
          const controller = new AbortController()
          request = controller
          try {
            const response = await fetch('/v1/plugins/system-load-widget/snapshot', {
              credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: controller.signal,
            })
            if (!response.ok) throw new Error('Load snapshot unavailable')
            const value = await response.json()
            if (value.load !== null && (!Array.isArray(value.load) || value.load.length !== 3 ||
                value.load.some(number => !Number.isFinite(number) || number < 0))) throw new Error('Invalid load snapshot')
            if (!disposed) setState({ phase: 'ready', load: value.load })
          } catch {
            if (!disposed && !controller.signal.aborted) setState({ phase: 'unavailable' })
          } finally {
            if (request === controller) request = undefined
          }
        }
        void refresh()
        const timer = setInterval(refresh, 15_000)
        window.addEventListener('focus', refresh)
        return () => {
          disposed = true
          request?.abort()
          clearInterval(timer)
          window.removeEventListener('focus', refresh)
        }
      }, [])

      const content = state.phase === 'ready' && state.load
        ? h('dl', { className: 'system-load-values', 'data-compact': compact || undefined }, (compact ? ['one'] : ['one', 'five', 'fifteen']).map((key, index) =>
          h('div', { key }, h('dt', null, t(key)), h('dd', null,
            formatNumber(state.load[index], { minimumFractionDigits: 2, maximumFractionDigits: 2 })))))
        : h('p', { role: 'status' }, t(state.phase === 'ready' ? 'unsupported' : state.phase))
      return h('section', { className: 'system-load-widget', 'aria-label': t('title') },
        h('h2', null, t('title')), content)
    }

    ctx.platformBrowser.panel({
      id: 'load', container: 'host:dashboard', scope: 'dashboard.widgets',
      label: { key: 'title', fallback: messages['zh-CN'].title }, component: SystemLoad,
      permissions: ['device:read'],
    })
  },
})
