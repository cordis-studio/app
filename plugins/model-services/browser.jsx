import './model-services.css'

export const modelServicesMessages = {
  'zh-CN': {
    title: '模型服务', local: '本机模型服务', service: '选择模型服务', providerOllama: 'Ollama',
    providerCompatible: 'OpenAI 兼容', settings: '插件配置', refresh: '刷新', retry: '重试', loading: '正在连接模型服务…',
    empty: '尚未连接本机模型服务', setup: '可在插件配置中启用本机模型服务。',
    status: '连接状态', online: '在线', installed: '可用模型', loaded: '已加载', runtimeNotReported: '此接口未提供加载状态。',
    version: '服务版本 {version}', totalLimit: '仅显示前 300 个模型。', search: '搜索模型', loadedOnly: '只看已加载',
    noModels: '服务尚未提供模型。', noMatches: '没有匹配的模型。', name: '模型标识', parameters: '参数量', size: '大小',
    quantization: '量化', format: '格式', family: '模型系列', owner: '发布方', updated: '更新时间', expiry: '加载到期时间',
    vram: '显存占用', context: '当前上下文长度', capabilities: '能力', detail: '模型详情', close: '关闭',
    copy: '复制模型标识', copied: '已复制模型标识。', copyFailed: '无法复制，请手动选中模型标识。',
    endpointLocal: '在 CordisS 所在设备使用', copyEndpoint: '复制客户端接口', copiedEndpoint: '已复制客户端接口。',
    copyFailedEndpoint: '无法复制，请手动选中接口地址。',
    notLoaded: '未加载', unavailable: '暂时无法读取服务。', stale: '连接暂时不可用，显示上次成功读取的数据。',
    timeout: '模型服务响应超时。', authorization: '模型服务拒绝访问，请检查凭据。', credentials: '管理员尚未设置服务凭据。',
    invalid_response: '服务返回的数据格式不符合所选接口。', not_found: '服务或模型已不可用。',
    completion: '文本生成', embedding: '向量嵌入', vision: '图像输入', tools: '工具调用', thinking: '推理',
  },
  en: {
    title: 'Model services', local: 'Local model service', service: 'Choose model service', providerOllama: 'Ollama',
    providerCompatible: 'OpenAI-compatible', settings: 'Plugin configuration', refresh: 'Refresh', retry: 'Retry', loading: 'Connecting to the model service…',
    empty: 'No local model service connected', setup: 'Enable the local model service in plugin settings.',
    status: 'Connection', online: 'Online', installed: 'Available models', loaded: 'Loaded', runtimeNotReported: 'This interface does not report runtime status.',
    version: 'Service version {version}', totalLimit: 'Showing the first 300 models.', search: 'Search models', loadedOnly: 'Loaded only',
    noModels: 'The service has no models available.', noMatches: 'No models match the search.', name: 'Model ID', parameters: 'Parameters', size: 'Size',
    quantization: 'Quantization', format: 'Format', family: 'Model family', owner: 'Owner', updated: 'Updated', expiry: 'Load expiry',
    vram: 'GPU memory', context: 'Runtime context length', capabilities: 'Capabilities', detail: 'Model details', close: 'Close',
    copy: 'Copy model ID', copied: 'Model ID copied.', copyFailed: 'Could not copy. You can select the model ID manually.',
    endpointLocal: 'Use on the device running CordisS', copyEndpoint: 'Copy client endpoint', copiedEndpoint: 'Client endpoint copied.',
    copyFailedEndpoint: 'Could not copy. You can select the address manually.',
    notLoaded: 'Not loaded', unavailable: 'The service is temporarily unavailable.', stale: 'Connection unavailable. Showing the last successful reading.',
    timeout: 'The model service timed out.', authorization: 'The model service denied access. Check the credentials.', credentials: 'The administrator has not configured service credentials.',
    invalid_response: 'The response does not match the selected interface.', not_found: 'The service or model is no longer available.',
    completion: 'Text generation', embedding: 'Embeddings', vision: 'Vision', tools: 'Tool calling', thinking: 'Reasoning',
  },
}

const capabilityLabels = new Set(['completion', 'embedding', 'vision', 'tools', 'thinking'])
const errors = new Set(['timeout', 'authorization', 'credentials', 'invalid_response', 'not_found'])
const root = '/v1/plugins/model-services/'

function bytes(value, locale) {
  if (value == null) return '—'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']
  const power = Math.max(0, Math.min(units.length - 1, Math.floor(Math.log2(value) / 10)))
  return (value / 1024 ** power).toLocaleString(locale, { maximumFractionDigits: 1 }) + ' ' + units[power]
}

function time(value, locale) {
  return value == null ? null : new Date(value).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })
}

function searchable(value, locale) {
  return value.normalize('NFKC').toLocaleLowerCase(locale)
}

export async function requestModelServices(path, { signal, parameters, method = 'GET', body } = {}) {
  const query = parameters ? '?' + new URLSearchParams(parameters) : ''
  const response = await fetch(root + path + query, {
    signal, method, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  })
  const payload = await response.json().catch(() => null)
  if (!response.ok || !payload || payload.error) {
    const error = new Error('Model services request failed')
    error.status = response.status
    error.code = payload?.error
    throw error
  }
  return payload
}

export function createModelServicesPage({
  React, ui, icons = {}, requestPlugin, useTranslation, useRevalidatedResource,
}) {
  const { useCallback, useEffect, useRef, useState } = React
  const { Button, Dialog, DialogPanel, Select = 'select', StatusMessage, ResourceTable } = ui
  const {
    BrainCircuit = () => null, Server = () => null, Layers = () => null,
    Cpu = () => null, Search = () => null, Copy = () => null, Settings = () => null,
  } = icons
  const request = requestPlugin ? (path, options) => requestPlugin('model-services', path, options) : requestModelServices
  const useWorkspaceNavigation = ui.useWorkspaceNavigation ?? (() => null)
  const sources = signal => request('services', { signal })

  function ModelDetail({ model, service, onClose, t, locale }) {
    const [copy, setCopy] = useState(null)
    const read = useCallback(signal => request('details', { signal, parameters: { service: service.id, model: model.id } }), [service.id, model.id])
    const { state } = useRevalidatedResource(service.provider === 'ollama' ? read : null, 30_000, { keepLastValue: true })
    const details = state.value ?? {}
    const rows = [
      ['name', model.id], ['family', details.family ?? model.family], ['format', details.format ?? model.format],
      ['parameters', details.parameters ?? model.parameters], ['quantization', details.quantization ?? model.quantization],
      ['size', model.size == null ? null : bytes(model.size, locale)], ['owner', model.owner], ['updated', time(model.updatedAt, locale)],
      ['vram', model.runtime?.vram == null ? null : bytes(model.runtime.vram, locale)],
      ['context', model.runtime?.contextLength?.toLocaleString(locale)],
      ['expiry', time(model.runtime?.expiresAt, locale)],
    ].filter(([, value]) => value != null)
    async function copyModel() {
      try {
        await navigator.clipboard.writeText(model.id)
        setCopy('copied')
      } catch {
        setCopy('copyFailed')
      }
    }
    return <Dialog open onOpenChange={open => { if (!open) onClose() }}>
      <DialogPanel side="right" mobile="fullscreen" title={t('detail')} closeLabel={t('close')}
        icon={<BrainCircuit size={19} aria-hidden="true" />} className="model-services-detail"
        footer={<Button type="button" variant="outline" onClick={copyModel}><Copy aria-hidden="true" />{t('copy')}</Button>}>
        <dl>{rows.map(([key, value]) => <div key={key}><dt>{t(key)}</dt><dd>{value}</dd></div>)}</dl>
        {!!details.capabilities?.length && <section className="model-capabilities">
          <h3>{t('capabilities')}</h3><ul>{details.capabilities.map(capability => (
            <li key={capability}>{capabilityLabels.has(capability) ? t(capability) : capability}</li>
          ))}</ul>
        </section>}
        {service.provider === 'ollama' && state.phase === 'unavailable' && <div className="model-status-line">
          <StatusMessage kind="error">{t(errors.has(state.code) ? state.code : 'unavailable')}</StatusMessage>
        </div>}
        {copy && <StatusMessage kind={copy === 'copied' ? 'success' : 'error'}>{t(copy)}</StatusMessage>}
      </DialogPanel>
    </Dialog>
  }

  function LocalEndpoint({ address, t }) {
    const [feedback, setFeedback] = useState(null)
    async function copyEndpoint() {
      try {
        await navigator.clipboard.writeText(address)
        setFeedback('copiedEndpoint')
      } catch {
        setFeedback('copyFailedEndpoint')
      }
    }
    return <div className="model-services-endpoint">
      <div><code>{address}</code><small>{t('endpointLocal')}</small></div>
      <Button type="button" size="icon" variant="ghost" aria-label={t('copyEndpoint')} title={t('copyEndpoint')} onClick={copyEndpoint}>
        <Copy size={17} aria-hidden="true" />
      </Button>
      {feedback && <StatusMessage kind={feedback === 'copiedEndpoint' ? 'success' : 'error'}>{t(feedback)}</StatusMessage>}
    </div>
  }

  return function ModelServicesPage({ serviceId, embedded = false } = {}) {
    const { t, locale } = useTranslation()
    const navigation = useWorkspaceNavigation()
    const [chosen, choose] = useState(null)
    const [search, setSearch] = useState(() => new URLSearchParams(window.location.search).get('local-model-q') ?? '')
    const [loadedOnly, setLoadedOnly] = useState(() => new URLSearchParams(window.location.search).get('local-model-loaded') === '1')
    const composing = useRef(false)
    const [model, setModel] = useState(null)
    useEffect(() => {
      if (!navigation || composing.current) return
      const params = new URLSearchParams(navigation.search)
      setSearch(params.get('local-model-q') ?? ''); setLoadedOnly(params.get('local-model-loaded') === '1')
    }, [navigation?.search])
    useEffect(() => {
      const sync = () => { if (composing.current) return
        const params = new URLSearchParams(window.location.search)
        setSearch(params.get('local-model-q') ?? ''); setLoadedOnly(params.get('local-model-loaded') === '1') }
      window.addEventListener('popstate', sync)
      return () => window.removeEventListener('popstate', sync)
    }, [])
    function writeFilters(query, loaded, replace = true) {
      const url = new URL(window.location.href)
      if (query) url.searchParams.set('local-model-q', query); else url.searchParams.delete('local-model-q')
      if (loaded) url.searchParams.set('local-model-loaded', '1'); else url.searchParams.delete('local-model-loaded')
      const href = url.pathname + url.search + url.hash
      if (navigation) (replace ? navigation.replace : navigation.navigate)(href)
      else window.history[replace ? 'replaceState' : 'pushState'](window.history.state, '', href)
    }
    const { state: sourcesState } = useRevalidatedResource(sources, 30_000, { keepLastValue: true })
    const services = sourcesState.value?.services ?? []
    const active = serviceId ? services.find(service => service.id === serviceId) : services.find(service => service.id === chosen) ?? services[0]
    const load = useCallback(signal => request('inventory', { signal, parameters: { service: active?.id } }), [active?.id])
    const { state } = useRevalidatedResource(active ? load : null, 15_000, { keepLastValue: true })
    const inventory = state.value
    const models = inventory?.models ?? []
    const loaded = models.filter(row => row.runtime !== null).length
    const query = searchable(search.trim(), locale)
    const filtered = models.filter(item => (!loadedOnly || !inventory?.runtimeAvailable || item.runtime !== null) &&
      searchable([item.id, item.owner, item.family, item.parameters, item.quantization].filter(Boolean).join(' '), locale).includes(query))
    const columns = [
      { id: 'name', header: t('name'), render: row =>
        <Button type="button" variant="ghost" className="model-services-name" onClick={() => setModel({ service: active.id, row })}>
          <BrainCircuit size={17} aria-hidden="true" />{row.id}
        </Button> },
      { id: 'parameters', header: t('parameters'), render: row => row.parameters ?? '—' },
      { id: 'size', header: t('size'), render: row => bytes(row.size, locale) },
      ...(inventory?.runtimeAvailable ? [{ id: 'runtime', header: t('loaded'), render: row =>
        <span className="model-services-state" data-loaded={row.runtime !== null}>{t(row.runtime ? 'loaded' : 'notLoaded')}</span> }] : []),
    ]
    return <div className={'model-services-page cordiss-ui-stack' + (embedded ? ' model-services-embedded' : '')}>
      {sourcesState.phase === 'loading' && <StatusMessage kind="info">{t('loading')}</StatusMessage>}
      {sourcesState.phase === 'unavailable' && <div className="model-status-line">
        <StatusMessage kind="error">{t(services.length ? 'stale' : 'unavailable')}</StatusMessage>
      </div>}
      {!embedded && sourcesState.phase === 'ready' && !services.length && <section className="model-services-empty">
        <div className="model-services-empty-icon"><BrainCircuit size={25} aria-hidden="true" /></div>
        <h2>{t('empty')}</h2><p>{t('setup')}</p>
        {sourcesState.value.canConfigure && <Button asChild variant="outline">
          <a href="#settings/plugins/model-services"><Settings aria-hidden="true" />{t('settings')}</a>
        </Button>}
      </section>}
      {embedded && sourcesState.phase === 'ready' && !active && <StatusMessage kind="error">{t('unavailable')}</StatusMessage>}
      {active && <>
        {!embedded && <header className="model-services-toolbar">
          <label className="model-services-picker">{Select === 'select' && <Server size={18} aria-hidden="true" />}
            <Select {...(Select !== 'select' && { icon: Server })} aria-label={t('service')} value={active.id} onChange={event => { choose(event.target.value); setSearch(''); setLoadedOnly(false); setModel(null); writeFilters('', false) }}>
              {services.map(service => <option value={service.id} key={service.id}>{service.label ?? t('local')}</option>)}
            </Select>
          </label>
          <div className="model-services-actions">
            {sourcesState.value?.canConfigure && <Button asChild size="icon" variant="ghost">
              <a href="#settings/plugins/model-services" title={t('settings')} aria-label={t('settings')}><Settings size={17} aria-hidden="true" /></a>
            </Button>}
          </div>
        </header>}
        {active.clientEndpoint && <LocalEndpoint key={active.clientEndpoint} address={active.clientEndpoint} t={t} />}
        {state.phase === 'loading' && <StatusMessage kind="info">{t('loading')}</StatusMessage>}
        {state.phase === 'unavailable' && <div className="model-status-line">
          <StatusMessage kind="error">{t(inventory ? 'stale' : errors.has(state.code) ? state.code : 'unavailable')}</StatusMessage>
        </div>}
        {inventory && <>
          <dl className="model-services-summary">
            <div><dt><Server size={16} aria-hidden="true" />{t('status')}</dt>
              <dd className="model-services-online">{t(state.phase === 'unavailable' ? 'unavailable' : 'online')}</dd>
              <small>{t(active.provider === 'ollama' ? 'providerOllama' : 'providerCompatible')}{inventory.version && ' · ' + t('version', { version: inventory.version })}</small>
            </div>
            <div><dt><Layers size={16} aria-hidden="true" />{t('installed')}</dt><dd>{models.length.toLocaleString(locale)}{inventory.truncated && '+'}</dd></div>
            <div><dt><Cpu size={16} aria-hidden="true" />{t('loaded')}</dt><dd>{inventory.runtimeAvailable ? loaded.toLocaleString(locale) : '—'}</dd>
              {!inventory.runtimeAvailable && <small>{t('runtimeNotReported')}</small>}
            </div>
          </dl>
          <div className="model-services-filters">
            <label className="model-services-search"><Search size={17} aria-hidden="true" /><span className="model-services-sr-only">{t('search')}</span>
              <input type="search" value={search} onChange={event => { const value = event.target.value; setSearch(value); if (!composing.current) writeFilters(value, loadedOnly) }}
                onCompositionStart={() => { composing.current = true }} onCompositionEnd={event => { const value = event.currentTarget.value; composing.current = false; setSearch(value); writeFilters(value, loadedOnly) }} placeholder={t('search')} />
            </label>
            {inventory.runtimeAvailable && <label className="model-services-loaded"><input type="checkbox" checked={loadedOnly}
              onChange={event => { const value = event.target.checked; setLoadedOnly(value); writeFilters(search, value, false) }} />{t('loadedOnly')}</label>}
          </div>
          <div className="model-services-table" tabIndex={0} aria-label={t('title')}>
            <ResourceTable rows={filtered} columns={columns} rowKey={row => row.id} emptyLabel={t(models.length ? 'noMatches' : 'noModels')} />
          </div>
          {inventory.truncated && <StatusMessage kind="info">{t('totalLimit')}</StatusMessage>}
        </>}
        {model?.service === active.id && <ModelDetail key={active.id + ':' + model.row.id} model={model.row} service={active}
          onClose={() => setModel(null)} t={t} locale={locale} />}
      </>}
    </div>
  }
}
