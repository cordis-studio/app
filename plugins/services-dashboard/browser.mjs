import { defineBrowserPlugin, useBrowserI18n } from '@cordiss/plugin-sdk/browser'
import { createElement as h, useEffect, useRef, useState } from '@cordiss/plugin-sdk/react'
import { useWorkspaceNavigation } from '@cordiss/plugin-sdk/ui'

const messages = {
  'zh-CN': {
    model: '模型服务', proxy: '代理服务', tokens: '已用 Token', tokenHistory: '每分钟 Token 消耗', recentHour: '近一小时',
    latestRecorded: '最近记录', tokensPerMinute: 'Token/分钟',
    tokenHint: '按请求开始时间汇总已记录的用量；未记录的时间段不补零。', noTokens: '暂无已记录的 Token 用量',
    unsettled: '部分用量待结算', unmeasured: '部分请求未提供 Token 用量', reconciled: '含人工对账用量',
    traffic: '实时吞吐', collecting: '正在收集流量数据', download: '下载', upload: '上传', connections: '活动连接',
    loading: '正在读取', unavailable: '暂不可用', unconfigured: '未配置', noAccess: '未开通', online: '已连接',
    modelOverview: '打开模型服务概览', tokenDetails: '查看 Token 用量记录',
    proxyOverview: '打开代理服务概览', connectionDetails: '查看活动连接',
  },
  en: {
    model: 'Model services', proxy: 'Proxy services', tokens: 'Tokens used', tokenHistory: 'Tokens per minute', recentHour: 'Last hour',
    latestRecorded: 'Latest recorded', tokensPerMinute: 'tokens/min',
    tokenHint: 'Recorded usage grouped by request start time; missing intervals are not filled with zero.', noTokens: 'No recorded token usage yet',
    unsettled: 'Some usage is unsettled', unmeasured: 'Some requests did not report tokens', reconciled: 'Includes reconciled usage',
    traffic: 'Live throughput', collecting: 'Collecting traffic data', download: 'Download', upload: 'Upload', connections: 'Active connections',
    loading: 'Loading', unavailable: 'Unavailable', unconfigured: 'Not configured', noAccess: 'Not enabled', online: 'Connected',
    modelOverview: 'Open model services overview', tokenDetails: 'View token usage',
    proxyOverview: 'Open proxy services overview', connectionDetails: 'View active connections',
  },
}

async function json(path, options, signal) {
  const response = await fetch(path, { ...options, signal, credentials: 'same-origin', cache: 'no-store', redirect: 'error' })
  if (!response.ok) throw Object.assign(new Error('Unavailable'), { denied: [401, 403, 404].includes(response.status) })
  return response.json()
}
const action = (name, input, signal) => json('/v1/actions/proxy-services.' + name, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ input }),
}, signal).then(value => value.result)

function useSnapshot(read, interval) {
  const [state, setState] = useState({ phase: 'loading' })
  useEffect(() => {
    let active = true, request, timer, cache
    async function refresh() {
      if (!active || request || document.hidden || navigator.onLine === false) return
      const controller = new AbortController()
      request = controller
      try {
        const value = await read(AbortSignal.any([controller.signal, AbortSignal.timeout(7000)]))
        if (active && !controller.signal.aborted) { cache = value; setState({ phase: 'ready', value, at: Date.now() }) }
      } catch (error) {
        if (active && !controller.signal.aborted) {
          if (error.denied) cache = undefined
          setState({ phase: 'unavailable', value: cache })
        }
      } finally {
        if (request === controller) request = undefined
        if (active && !document.hidden) timer = setTimeout(refresh, interval)
      }
    }
    function visibility() {
      clearTimeout(timer)
      if (document.hidden) { request?.abort(); request = undefined }
      else if (navigator.onLine === false) setState({ phase: 'unavailable', value: cache })
      else void refresh()
    }
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('focus', visibility)
    window.addEventListener('online', visibility)
    window.addEventListener('offline', visibility)
    void refresh()
    return () => { active = false; clearTimeout(timer); request?.abort(); document.removeEventListener('visibilitychange', visibility)
      window.removeEventListener('focus', visibility); window.removeEventListener('online', visibility); window.removeEventListener('offline', visibility) }
  }, [read, interval])
  return state
}

async function modelSnapshot(signal) {
  const overview = await json('/v1/plugins/model-services/gateway/overview', {}, signal)
  if (!overview.available) throw new Error('Unavailable')
  if (!overview.canManage && !overview.account?.enabled) return { noAccess: true }
  let series
  try { series = await json('/v1/plugins/model-services/gateway/usage/timeseries', {}, signal) }
  catch (error) { if (signal.aborted || error.denied) throw error }
  return { tokens: overview.usage?.totalTokens, series }
}

async function proxySnapshot(signal) {
  const source = await action('services', {}, signal)
  const services = source?.services ?? []
  if (!services.length) return { unconfigured: true }
  let selected
  try { selected = sessionStorage.getItem('cordiss.proxy.controller') } catch { /* default to the first accessible controller */ }
  const service = services.find(item => item.id === selected) ?? services[0]
  const [statusResult, connectionResult] = await Promise.allSettled([
    action('status', { service: service.id }, signal), action('connections', { service: service.id }, signal),
  ])
  signal.throwIfAborted()
  if (statusResult.status !== 'fulfilled') throw statusResult.reason
  if (connectionResult.status === 'rejected' && connectionResult.reason?.denied) throw connectionResult.reason
  const status = statusResult.value
  if (status?.state !== 'ready') throw Object.assign(new Error('Unavailable'), {
    denied: ['unauthorized', 'secret_missing', 'forbidden'].includes(status?.state),
  })
  const connections = connectionResult.status === 'fulfilled' ? connectionResult.value : null
  const groups = status.groups ?? []
  const current = groups.find(group => group.name === 'CordisS')?.current ?? groups.find(group => group.current)?.current
  return { serviceId: service.id, label: service.label, current, connections: connections?.connections?.length,
    truncated: connections?.truncated, download: connections?.downloadTotal, upload: connections?.uploadTotal }
}

function useProxyHistory(snapshot) {
  const previous = useRef(null)
  const [history, setHistory] = useState([])
  useEffect(() => {
    const value = snapshot.value
    if (snapshot.phase !== 'ready' || !value || value.unconfigured ||
        !Number.isFinite(value.download) || !Number.isFinite(value.upload)) {
      previous.current = null
      if (!value || value?.unconfigured) setHistory([])
      return
    }
    const prior = previous.current, at = snapshot.at
    if (prior && prior.serviceId === value.serviceId) {
      const seconds = (at - prior.at) / 1000
      if (seconds > 0 && seconds <= 30 && value.download >= prior.download && value.upload >= prior.upload) {
        const point = { at, download: (value.download - prior.download) / seconds, upload: (value.upload - prior.upload) / seconds }
        setHistory(current => [...current.filter(item => item.at >= at - 120_000), point].slice(-24))
      } else if (seconds > 30 || value.download < prior.download || value.upload < prior.upload) setHistory([])
    } else if (prior) setHistory([])
    previous.current = { serviceId: value.serviceId, at, download: value.download, upload: value.upload }
  }, [snapshot.phase, snapshot.at, snapshot.value])
  return history
}

function icon(path) {
  return h('svg', { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8,
    strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d: path }))
}
const glyphs = {
  model: 'M12 6a3 3 0 0 0-6-.4A3 3 0 0 0 4 11a3 3 0 0 0 0 5 3 3 0 0 0 5 2.4 3 3 0 0 0 3 1.6V6Zm0 2h4l2-2m-6 6h7m-7 4h4l2 2',
  proxy: 'M9 3h6v5H9zM12 8v5m-7 4v-4h14v4M2 17h6v4H2zm14 0h6v4h-6z',
  overview: 'M7 17 17 7M7 7h10v10',
  details: 'M3 3v18h18M7 16l4-4 3 3 5-7',
}

function Sparkline({ tracks, start, end, maxGap, label }) {
  const all = tracks.flatMap(track => track.points).filter(point => Number.isFinite(point.at) && Number.isFinite(point.value) && point.value >= 0)
  if (!all.length) return null
  const left = Number.isFinite(start) ? start : Math.min(...all.map(point => point.at))
  const right = Number.isFinite(end) && end > left ? end : Math.max(left + 1, ...all.map(point => point.at))
  const top = Math.max(1, ...all.map(point => point.value))
  const x = at => Math.max(0, Math.min(100, (at - left) / (right - left) * 100))
  const y = value => 92 - value / top * 80
  const paths = []
  for (const track of tracks) {
    let group = []
    const flush = () => {
      if (group.length > 1) paths.push(h('path', { key: track.name + '-line-' + group[0].at,
        d: group.map((point, index) => `${index ? 'L' : 'M'}${x(point.at).toFixed(2)} ${y(point.value).toFixed(2)}`).join(' '),
        className: 'services-dashboard-line', 'data-series': track.name, vectorEffect: 'non-scaling-stroke' }))
      for (const point of group) paths.push(h('circle', { key: track.name + '-point-' + point.at, cx: x(point.at), cy: y(point.value),
        r: 1.4, className: 'services-dashboard-point', 'data-series': track.name }))
      group = []
    }
    for (const point of track.points) {
      if (!Number.isFinite(point.at) || !Number.isFinite(point.value) || point.value < 0) continue
      if (group.length && point.at - group.at(-1).at > maxGap) flush()
      group.push(point)
    }
    flush()
  }
  return h('svg', { className: 'services-dashboard-chart', viewBox: '0 0 100 100', preserveAspectRatio: 'none', role: 'img', 'aria-label': label },
    h('path', { d: 'M0 92H100 M0 52H100 M0 12H100', className: 'services-dashboard-grid', vectorEffect: 'non-scaling-stroke' }), paths)
}

function bytes(value, locale) {
  if (!Number.isFinite(value) || value < 0) return '—'
  const units = ['B', 'KiB', 'MiB', 'GiB'], power = value ? Math.min(units.length - 1, Math.floor(Math.log2(Math.max(1, value)) / 10)) : 0
  return (value / 1024 ** power).toLocaleString(locale, { maximumFractionDigits: 1 }) + ' ' + units[power] + '/s'
}

export default defineBrowserPlugin({
  name: 'services-dashboard', inject: ['platformBrowser', 'platformI18n'], messages,
  apply(ctx) {
    const scope = ctx.platformI18n.scope()
    function Widget({ viewport, kind }) {
      const { t, locale, formatNumber } = useBrowserI18n(scope)
      const navigation = useWorkspaceNavigation()
      const snapshot = useSnapshot(kind === 'model' ? modelSnapshot : proxySnapshot, kind === 'model' ? 15_000 : 5_000)
      const proxyHistory = useProxyHistory(kind === 'proxy' ? snapshot : { phase: 'loading' })
      const value = snapshot.value
      const compact = viewport?.width > 0 && viewport.width < 260 || viewport?.height > 0 && viewport.height < 125
      const number = count => Number.isFinite(count) ? formatNumber(count) : '—'
      const overviewHref = kind === 'model' ? '/app/plugins/model-services/overview' : '/app/plugins/proxy-services/overview'
      const detailsHref = kind === 'model' ? '/app/plugins/model-services/usage' : '/app/plugins/proxy-services/connections'
      const detailsLabel = t(kind === 'model' ? 'tokenDetails' : 'connectionDetails')
      function follow(event, href) {
        if (!navigation || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
        event.preventDefault(); navigation.navigate(href)
      }
      function link(href, label, shape) {
        return h('a', { href, title: label, 'aria-label': label, className: 'services-dashboard-action', onClick: event => follow(event, href) }, icon(shape))
      }
      const header = h('header', { className: 'services-dashboard-heading' },
        h('h2', null, h('span', { className: 'services-dashboard-icon' }, icon(glyphs[kind])), t(kind)),
        h('div', { className: 'services-dashboard-actions' }, link(detailsHref, detailsLabel, glyphs.details),
          link(overviewHref, t(kind === 'model' ? 'modelOverview' : 'proxyOverview'), glyphs.overview)))
      const modelPoints = (value?.series?.points ?? []).map(point => ({ at: Date.parse(point.at), value: point.tokens }))
      const modelChart = h(Sparkline, { tracks: [{ name: 'tokens', points: modelPoints }],
        start: Date.parse(value?.series?.windowStart), end: Date.parse(value?.series?.windowEnd), maxGap: 90_000, label: t('tokenHistory') })
      const proxyTracks = ['download', 'upload'].map(name => ({ name,
        points: proxyHistory.map(point => ({ at: point.at, value: point[name] })) }))
      const proxyChart = h(Sparkline, { tracks: proxyTracks, start: proxyHistory.at(-1)?.at - 120_000,
        end: proxyHistory.at(-1)?.at, maxGap: 12_000, label: t('traffic') })
      const latest = proxyHistory.at(-1)
      return h('section', { className: 'services-dashboard-widget', 'data-kind': kind, 'data-compact': compact || undefined, 'aria-label': t(kind) }, header,
        snapshot.phase === 'loading' ? h('p', { role: 'status' }, t('loading')) :
          !value ? h('p', { role: 'status' }, t('unavailable')) : value.noAccess || value.unconfigured
            ? h('p', { role: 'status' }, t(value.noAccess ? 'noAccess' : 'unconfigured')) : kind === 'model'
              ? h('div', { className: 'services-dashboard-body' },
                  h('div', { className: 'services-dashboard-summary' },
                    h('a', { href: detailsHref, className: 'services-dashboard-primary', onClick: event => follow(event, detailsHref) },
                      h('span', null, t('tokens')), h('strong', null, number(value.tokens))),
                    h('span', { className: 'services-dashboard-chart-label', title: t('tokenHint') }, t('tokenHistory'), ' · ', t('recentHour'))),
                  value.series ? modelPoints.length ? modelChart : h('p', { className: 'services-dashboard-empty' }, t('noTokens')) :
                    h('p', { className: 'services-dashboard-empty' }, t('unavailable')),
                  modelPoints.length > 0 && h('small', { className: 'services-dashboard-note',
                    title: new Date(modelPoints.at(-1).at).toLocaleTimeString(locale) },
                    t('latestRecorded'), ' ', number(modelPoints.at(-1).value), ' ', t('tokensPerMinute')),
                  value.series && (value.series.hasUnsettled || value.series.hasUnmeasured || value.series.hasReconciled) &&
                    h('small', { className: 'services-dashboard-note' }, [value.series.hasUnsettled && t('unsettled'),
                      value.series.hasUnmeasured && t('unmeasured'), value.series.hasReconciled && t('reconciled')].filter(Boolean).join(' · ')))
              : h('div', { className: 'services-dashboard-body' },
                  proxyHistory.length ? h('div', { className: 'services-dashboard-proxy-plot' }, proxyChart,
                    h('div', { className: 'services-dashboard-legend' },
                      h('span', { 'data-series': 'download' }, t('download'), ' ', bytes(latest?.download, locale)),
                      h('span', { 'data-series': 'upload' }, t('upload'), ' ', bytes(latest?.upload, locale)))) :
                    h('p', { className: 'services-dashboard-empty' }, t('collecting'))),
        snapshot.phase === 'unavailable' && value && h('small', { role: 'status', className: 'services-dashboard-note' }, t('unavailable')))
    }
    function Model(props) { return h(Widget, { ...props, kind: 'model' }) }
    function Proxy(props) { return h(Widget, { ...props, kind: 'proxy' }) }
    for (const [id, component] of [['model', Model], ['proxy', Proxy]]) ctx.platformBrowser.panel({
      id, container: 'host:dashboard', scope: 'dashboard.widgets',
      label: { key: id, fallback: messages['zh-CN'][id] }, component, defaultSize: { w: 4, h: 2 }, hasHeading: true, permissions: ['device:read'],
    })
  },
})
