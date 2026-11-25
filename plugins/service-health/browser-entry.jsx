import { defineBrowserPlugin, useBrowserI18n } from '@cordiss/plugin-sdk/browser'
import { useCallback, useEffect, useRef, useState } from '@cordiss/plugin-sdk/react'
import { Button, Select, StatusMessage } from '@cordiss/plugin-sdk/ui'
import './style.css'

const messages = {
  'zh-CN': {
    title: '服务健康', refresh: '立即检查', configure: '配置服务', active: '{healthy} / {total} 个服务正常',
    all: '全部服务', issues: '仅异常', filter: '筛选服务', checking: '正在检查', offline: '无法读取检查结果。',
    stale: '当前无法更新，显示上一次检查结果。', empty: '没有可检查的服务', clear: '全部服务均正常',
    explanation: '在插件详情启用本机检查，或由宿主管理员配置其他受信任的服务。',
    http: 'HTTP 状态', latency: '响应时间', checked: '上次检查', ms: '{value} 毫秒', missing: '—',
    healthy: '正常', redirect: '返回重定向', restricted: '需要授权', unhealthy: '响应异常',
    timeout: '超时', unreachable: '无法连接', credentials: '缺少凭据',
  },
  en: {
    title: 'Service health', refresh: 'Check now', configure: 'Configure services', active: '{healthy} of {total} services healthy',
    all: 'All services', issues: 'Issues only', filter: 'Filter services', checking: 'Checking', offline: 'Health results are unavailable.',
    stale: 'Could not refresh. Showing the last health check.', empty: 'No services to monitor', clear: 'All services are healthy',
    explanation: 'Enable the local check in plugin settings, or ask the host administrator to configure trusted services.',
    http: 'HTTP status', latency: 'Response time', checked: 'Last check', ms: '{value} ms', missing: '—',
    healthy: 'Healthy', redirect: 'Redirect', restricted: 'Authorization required', unhealthy: 'Unexpected response',
    timeout: 'Timed out', unreachable: 'Unreachable', credentials: 'Missing credentials',
  },
}

const states = new Set(['healthy', 'redirect', 'restricted', 'unhealthy', 'timeout', 'offline', 'credentials'])
const stateLabel = status => status === 'offline' ? 'unreachable' : states.has(status) ? status : 'unreachable'

function Pulse({ size = 24 }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 12h4l3-7 4 14 3-7h4" /></svg>
}

function ServiceHealth({ scope }) {
  const { t, formatNumber, formatDateTime } = useBrowserI18n(scope)
  const [state, setState] = useState(null)
  const [checking, setChecking] = useState(false)
  const [failed, setFailed] = useState(false)
  const [filter, setFilter] = useState('all')
  const current = useRef(null)
  const read = useCallback(async (manual = false) => {
    if (current.current) return
    const request = new AbortController()
    current.current = request
    setChecking(true)
    try {
      const response = await fetch('/v1/plugins/service-health/status' + (manual ? '?refresh=1' : ''), {
        credentials: 'same-origin', cache: 'no-store', signal: request.signal,
      })
      if (response.status === 401 || response.status === 403) setState(null)
      if (!response.ok) throw new Error('Unable to load health results')
      const value = await response.json()
      if (!Array.isArray(value.services) || !Number.isInteger(value.intervalSeconds)) throw new Error('Invalid health results')
      if (!request.signal.aborted) { setState(value); setFailed(false) }
    } catch {
      if (!request.signal.aborted) setFailed(true)
    } finally {
      if (current.current === request) {
        current.current = null
        if (!request.signal.aborted) setChecking(false)
      }
    }
  }, [])

  useEffect(() => {
    void read()
    return () => {
      current.current?.abort()
      current.current = null
    }
  }, [read])

  const delay = state?.intervalSeconds
  useEffect(() => {
    if (!delay) return
    function active() { if (!document.hidden) void read() }
    const interval = setInterval(active, delay * 1000)
    document.addEventListener('visibilitychange', active)
    return () => {
      clearInterval(interval)
      document.removeEventListener('visibilitychange', active)
    }
  }, [delay, read])

  const services = state?.services ?? []
  const healthy = services.filter(item => item.status === 'healthy').length
  const rows = (filter === 'issues' ? services.filter(item => item.status !== 'healthy') : [...services])
    .sort((a, b) => Number(a.status === 'healthy') - Number(b.status === 'healthy'))
  return <section className="service-health-page" aria-label={t('title')}>
    <div className="service-health-toolbar">
      {services.length > 0 && <>
        <strong>{t('active', { healthy: formatNumber(healthy), total: formatNumber(services.length) })}</strong>
        <Select aria-label={t('filter')} value={filter} onChange={event => setFilter(event.currentTarget.value)}>
          <option value="all">{t('all')}</option><option value="issues">{t('issues')}</option>
        </Select>
      </>}
      <Button type="button" variant="outline" disabled={checking} onClick={() => void read(true)}><Pulse size={17} />{t(checking ? 'checking' : 'refresh')}</Button>
      {state?.canConfigure && <Button variant="ghost" asChild><a href="#settings/plugins/service-health">{t('configure')}</a></Button>}
    </div>
    {failed && <StatusMessage kind="error">{t(state ? 'stale' : 'offline')}</StatusMessage>}
    {state && services.length === 0 && <div className="service-health-empty">
      <Pulse size={28} /><strong>{t('empty')}</strong><p>{t('explanation')}</p>
    </div>}
    {services.length > 0 && rows.length === 0 && <StatusMessage kind="info">{t('clear')}</StatusMessage>}
    {rows.length > 0 && <ul className="service-health-grid" role="list">
      {rows.map(item => <li className="service-health-card" key={item.id}>
        <header><Pulse size={18} /><h2>{item.label}</h2><span className="service-health-state" data-state={item.status}>
          {t(stateLabel(item.status))}
        </span></header>
        <dl>
          <div><dt>{t('http')}</dt><dd>{item.httpStatus ?? t('missing')}</dd></div>
          <div><dt>{t('latency')}</dt><dd>{item.latencyMs == null ? t('missing') : t('ms', { value: formatNumber(item.latencyMs) })}</dd></div>
          <div><dt>{t('checked')}</dt><dd><time dateTime={item.checkedAt}>{formatDateTime(new Date(item.checkedAt),
            { dateStyle: 'short', timeStyle: 'medium' })}</time></dd></div>
        </dl>
      </li>)}
    </ul>}
  </section>
}

export default defineBrowserPlugin({
  name: 'service-health',
  inject: ['platformBrowser', 'platformI18n'],
  messages,
  apply(ctx) {
    const scope = ctx.platformI18n.scope()
    const title = { key: 'title', fallback: messages['zh-CN'].title }
    ctx.platformBrowser.route({ id: 'main', path: '', title, icon: Pulse, permissions: ['device:read'],
      component: () => <ServiceHealth scope={scope} /> })
    ctx.platformBrowser.menu({ id: 'main', route: 'main', label: title, icon: Pulse })
  },
})
