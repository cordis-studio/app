import legacyRoutes from './legacy-management-routes.json'
import { browserUuid } from './browser-random.js'

export const managementMessages = {
  'zh-CN': {
    proxyManagement: '订阅服务管理', proxyAccounts: '账号', proxyConfig: '配置', proxyExtensions: '扩展', proxyRuntime: '运行',
    proxyAccountsNav: '订阅账号', proxyConfigNav: '服务配置', proxyExtensionsNav: '服务扩展', proxyRuntimeNav: '服务运行', proxyOperationsNav: '服务操作',
    navGroupGateway: '网关', navGroupSubscription: '订阅服务', navGroupLocal: '本机',
    proxyAll: '全部操作', proxySelect: '选择订阅服务', proxyNoSources: '暂无订阅服务', proxyNoAccounts: '暂无账号', proxyNoExtensions: '暂无扩展',
    proxySearchOperations: '搜索操作', proxySearchAccounts: '搜索账号', proxyImport: '导入凭据', proxyModels: '查看模型', proxyVerify: '验证凭据',
    proxyRefresh: '刷新凭据', proxyDownload: '下载凭据', proxyDelete: '删除凭据', proxyDeleteDetail: '删除后需要重新授权。',
    proxyEnable: '启用', proxyDisable: '停用', proxyUnavailable: '不可用',
    proxyAddItem: '添加项目', proxyRemoveItem: '移除项目', proxyAddField: '添加字段', proxyFieldName: '字段名', proxyFieldValue: '字段值',
    proxyClearSecret: '清除已有密钥', proxyUpload: '上传文件', proxyDownloadResult: '下载结果',
    proxyExecute: '执行', proxyResult: '结果', proxyParameters: '请求参数', proxyBody: '请求内容', proxyPath: '接口路径',
    proxyResultFormat: '结果格式',
    proxyApiVersion: '接口版本',
    proxyLegacy: 'v0 兼容接口',
    proxyMethod: '请求方法', proxyConfirmDelete: '确认执行该删除操作？', proxyText: '文本', proxyFile: '文件',
    proxyInvalidJson: '请输入有效的 JSON。', proxyOperationFailed: '操作未完成，请检查结果后重试。',
    proxyConflict: '配置已更改，请重新打开后再试。',
    proxyManagedFieldProtected: '这些连接设置由平台管理，暂时不能在此修改。',
    proxyInstalled: '已安装', proxyStore: '扩展商店', proxyInstall: '安装扩展', proxyRemoveExtension: '删除扩展',
    proxyRemoveExtensionDetail: '删除后，该扩展将不再运行。', proxyOpen: '打开', proxyLatest: '版本检查',
  },
  en: {
    proxyManagement: 'Subscription management', proxyAccounts: 'Accounts', proxyConfig: 'Configuration', proxyExtensions: 'Extensions', proxyRuntime: 'Runtime',
    proxyAccountsNav: 'Subscription accounts', proxyConfigNav: 'Service configuration', proxyExtensionsNav: 'Service extensions',
    navGroupGateway: 'Gateway', navGroupSubscription: 'Subscription service', navGroupLocal: 'Local',
    proxyRuntimeNav: 'Service runtime', proxyOperationsNav: 'Service operations',
    proxyAll: 'All operations', proxySelect: 'Select subscription service', proxyNoSources: 'No subscription service', proxyNoAccounts: 'No accounts', proxyNoExtensions: 'No extensions',
    proxySearchOperations: 'Search operations', proxySearchAccounts: 'Search accounts', proxyImport: 'Import credential', proxyModels: 'View models', proxyVerify: 'Verify credential',
    proxyRefresh: 'Refresh credential', proxyDownload: 'Download credential', proxyDelete: 'Delete credential', proxyDeleteDetail: 'You will need to authorize it again.',
    proxyEnable: 'Enable', proxyDisable: 'Disable', proxyUnavailable: 'Unavailable',
    proxyAddItem: 'Add item', proxyRemoveItem: 'Remove item', proxyAddField: 'Add field', proxyFieldName: 'Field name', proxyFieldValue: 'Field value',
    proxyClearSecret: 'Clear saved secret', proxyUpload: 'Upload file', proxyDownloadResult: 'Download result',
    proxyExecute: 'Run', proxyResult: 'Result', proxyParameters: 'Request parameters', proxyBody: 'Request body', proxyPath: 'API path',
    proxyResultFormat: 'Result format',
    proxyApiVersion: 'API version',
    proxyLegacy: 'v0 compatibility',
    proxyMethod: 'Request method', proxyConfirmDelete: 'Run this delete operation?', proxyText: 'Text', proxyFile: 'File',
    proxyInvalidJson: 'Enter valid JSON.', proxyOperationFailed: 'The operation did not complete. Check the result and try again.',
    proxyConflict: 'The configuration changed. Reopen it and try again.',
    proxyManagedFieldProtected: 'These connection settings are managed by the platform and cannot be changed here yet.',
    proxyInstalled: 'Installed', proxyStore: 'Extension store', proxyInstall: 'Install extension', proxyRemoveExtension: 'Delete extension',
    proxyRemoveExtensionDetail: 'The extension will stop running.', proxyOpen: 'Open', proxyLatest: 'Check version',
  },
}

const operations = [
  ['配置读取', 'Read configuration', 'GET', 'config'], ['配置替换', 'Replace configuration', 'PUT', 'config'],
  ['配置修改', 'Update configuration', 'PATCH', 'config'], ['配置删除', 'Delete configuration field', 'DELETE', 'config/field'],
  ['配置导出', 'Export configuration', 'GET', 'config.yaml', 'text'], ['配置导入', 'Import configuration', 'PUT', 'config.yaml', 'text'],
  ['版本检查', 'Check version', 'GET', 'server/latest-version'], ['上游请求', 'Upstream request', 'POST', 'requests/api-call'],
  ['冷却重置', 'Reset cooldown', 'POST', 'routing/cooldown/reset'], ['模型定义', 'Model definitions', 'GET', 'routing/model-definitions/codex'],
  ['刷新模型定义', 'Refresh model definitions', 'POST', 'routing/model-definitions/refresh'],
  ['刷新模型', 'Refresh models', 'POST', 'models/refresh'],
  ['读取日志', 'Read logs', 'GET', 'observability/logs'], ['清除日志', 'Clear logs', 'DELETE', 'observability/logs'],
  ['错误日志', 'Error logs', 'GET', 'observability/logs/errors'], ['请求日志', 'Request log', 'GET', 'observability/logs/requests/id'],
  ['查看用量', 'View usage', 'GET', 'observability/usage/api-keys'], ['提取用量', 'Take queued usage', 'GET', 'observability/usage/queue'],
  ['凭据列表', 'List credentials', 'GET', 'credentials'], ['凭据导入', 'Import credential', 'POST', 'credentials'],
  ['凭据删除', 'Delete credential', 'DELETE', 'credentials'], ['凭据下载', 'Download credential', 'GET', 'credentials/download', 'bytes'],
  ['凭据模型', 'Credential models', 'GET', 'credentials/models'], ['凭据状态', 'Credential status', 'PATCH', 'credentials/status'],
  ['凭据字段', 'Credential fields', 'PATCH', 'credentials/fields'], ['凭据刷新', 'Refresh credentials', 'POST', 'credentials/refresh'],
  ['凭据验证', 'Verify credential', 'POST', 'credentials/verify'],
  ['开始授权', 'Start authorization', 'GET', 'oauth/auth-url'], ['查询授权', 'Authorization status', 'GET', 'oauth/status'],
  ['取消授权', 'Cancel authorization', 'DELETE', 'oauth/session'], ['提交回调', 'Submit callback', 'POST', 'oauth/callback'],
  ['绑定 ChatGPT', 'Bind ChatGPT', 'POST', 'oauth/siwc/bind'], ['查询绑定', 'Binding status', 'GET', 'oauth/siwc/status'],
  ['凭据绑定状态', 'Credential binding status', 'GET', 'credentials/siwc/status'],
  ['导入 Vertex', 'Import Vertex', 'POST', 'oauth/import'],
  ['扩展列表', 'List extensions', 'GET', 'plugins'], ['扩展商店', 'Extension store', 'GET', 'plugins/store'],
  ['安装扩展', 'Install extension', 'POST', 'plugins/store/id/install'], ['删除扩展', 'Delete extension', 'DELETE', 'plugins/id'],
  ['扩展额度查询', 'Read extension quota', 'GET', 'plugins/id/quota'], ['扩展额度获取', 'Fetch extension quota', 'POST', 'plugins/id/quota'],
  ['扩展额度重置', 'Reset extension quota', 'DELETE', 'plugins/id/quota'], ['自定义操作', 'Custom operation', 'GET', 'config'],
]
const legacyOperations = legacyRoutes.map(entry => [entry.path, entry.path, entry.methods[0], entry.path, undefined, 'v0', entry.methods])

const sectionNames = {
  server: ['服务', 'Server'], management: ['管理', 'Management'], access: ['访问', 'Access'], requests: ['请求', 'Requests'],
  routing: ['路由', 'Routing'], oauth: ['订阅', 'Subscriptions'], observability: ['运行记录', 'Observability'],
  multimedia: ['多媒体', 'Multimedia'], 'api-keys': ['上游 API', 'Upstream APIs'], plugins: ['扩展', 'Extensions'],
  client: ['客户端', 'Client'], 'config-version': ['配置版本', 'Configuration version'],
  models: ['模型', 'Models'], upstream: ['上游', 'Upstream'],
}
const fieldNames = {
  name: ['名称', 'Name'], 'base-url': ['接口地址', 'API address'], keys: ['密钥', 'Keys'], 'api-key': ['API 密钥', 'API key'],
  models: ['模型', 'Models'], 'proxy-url': ['代理地址', 'Proxy address'], priority: ['优先级', 'Priority'], weight: ['权重', 'Weight'],
  debug: ['调试', 'Debug'],
}
const secretName = /^(?:api[-_]?keys?|secret(?:[-_]?key)?|private[-_]?key|client[-_]?secret|password|(?:(?:access|refresh|id|auth|session)[-_]?)?token|credential|authorization)$/i
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const uid = browserUuid
const operationError = error => error?.code === 'managed_proxy_protected_field' ? 'proxyManagedFieldProtected' : 'proxyOperationFailed'

function makeNode(value, name = '', parents = []) {
  const common = { id: uid(), name, parents }
  if (Array.isArray(value)) return { ...common, kind: 'array', children: value.map((item, index) => makeNode(item, String(index + 1), [...parents, name])) }
  if (isObject(value)) return { ...common, kind: 'object', children: Object.entries(value).map(([key, item]) => makeNode(item, key, [...parents, name])) }
  if (typeof value === 'string' && (secretName.test(name) || /^\d+$/.test(name) && /^api[-_]?keys?$/i.test(parents.at(-1) ?? ''))) {
    return { ...common, kind: 'secret', original: value, value: '', clear: false }
  }
  return { ...common, kind: value === null ? 'null' : typeof value, value }
}
function nodeValue(node) {
  if (node.kind === 'array') return node.children.map(nodeValue)
  if (node.kind === 'object') return Object.fromEntries(node.children.map(child => [child.name, nodeValue(child)]))
  if (node.kind === 'secret') return node.clear ? '' : node.value || node.original
  return node.value
}
function editNode(tree, id, action) {
  const copy = structuredClone(tree)
  function visit(node) {
    if (node.id === id) { action(node); return true }
    return node.children?.some(visit) ?? false
  }
  visit(copy)
  return copy
}
function emptyValue(node) {
  if (node.kind === 'object') return Object.fromEntries(node.children.map(child => [child.name, emptyValue(child)]))
  if (node.kind === 'array') return []
  if (node.kind === 'boolean') return false
  if (node.kind === 'number') return 0
  if (node.kind === 'null') return null
  return ''
}
function redact(value, name = '') {
  if (Array.isArray(value)) return value.map(item => redact(item, name))
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) =>
    [key, key === 'account' && value.account_type === 'api_key' && typeof item === 'string' ? '••••••' : redact(item, key)]))
  return secretName.test(name) && typeof value === 'string' ? '••••••' : value
}
function redactText(value) {
  return value.replace(/\bsk-[A-Za-z0-9_-]{16,}/g, '••••••')
    .replace(/(Bearer\s+)[^\s,]+/gi, '$1••••••')
    .replace(/((?:api[-_]?keys?|secret(?:[-_]?key)?|private[-_]?key|client[-_]?secret|password|(?:(?:access|refresh|id|auth|session)[-_]?)?token|credential|authorization)\s*[:=]\s*)[^\r\n]+/gi, '$1••••••')
}
function encodeFile(bytes) {
  let text = ''
  for (let index = 0; index < bytes.length; index += 0x8000) text += String.fromCharCode(...bytes.subarray(index, index + 0x8000))
  return btoa(text)
}
function downloadBytes(base64, name, type = 'application/octet-stream') {
  const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0))
  const url = URL.createObjectURL(new Blob([bytes], { type }))
  const link = document.createElement('a')
  link.href = url; link.download = name.replace(/[^A-Za-z0-9._-]/g, '_') || 'download'; link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function createProxyManagementPage({ React, ui, icons, useTranslation, useRevalidatedResource, request, read, GatewayRow, Empty, SubscriptionDialog, SearchBox }) {
  const { useCallback, useEffect, useId, useRef, useState } = React
  const { Button, ConfirmAction, Dialog, DialogPanel, Select, StatusMessage, Tabs, TabsContent, TabsList, TabsTrigger } = ui
  const PageToolbar = ui.PageToolbar ?? (({ children, className }) => <div className={className}>{children}</div>)
  const { Activity, AlertCircle, ChevronDown, Download, Globe, KeyRound, Layers, Plus, Server, Settings, Shield, Trash, Upload } = icons

  async function invokeRaw(source, method, path, { query, body, format, file, apiVersion } = {}) {
    return request(`gateway/management/${source.id}/request`, { method: 'POST', body: {
      method, path, ...(query && { query }), ...(body !== undefined && { body }), ...(format && { format }), ...(file && { file }),
      ...(apiVersion && { apiVersion }),
    } })
  }
  async function invoke(source, method, path, options = {}) {
    const result = await invokeRaw(source, method, path, options)
    if (result.status < 200 || result.status >= 300) throw new Error('Proxy operation failed')
    return result
  }
  function useManagement(source, path, query) {
    const signature = JSON.stringify(query ?? {})
    const callback = useCallback(async signal => {
      const result = await request(`gateway/management/${source.id}/request`, { method: 'POST', signal, body: {
        method: 'GET', path, query: JSON.parse(signature),
      } })
      if (result.status < 200 || result.status >= 300) throw new Error('Proxy unavailable')
      return result.result
    }, [source.id, path, signature])
    return useRevalidatedResource(callback, 30_000, { keepLastValue: true, timeoutMs: path === 'plugins/store' ? 20_000 : 5000 })
  }
  function ResourceStatus({ state, t }) {
    return state.phase === 'loading' ? <StatusMessage kind="info">{t('gatewayLoading')}</StatusMessage>
      : state.phase === 'unavailable' ? <StatusMessage kind="error">{t(state.value ? 'gatewayStale' : 'gatewayUnavailable')}</StatusMessage> : null
  }

  function ModelsDialog({ source, item, onClose, t }) {
    const resource = useManagement(source, 'credentials/models', { name: item.name })
    const models = Array.isArray(resource.state.value?.models) ? resource.state.value.models : []
    return <Dialog open onOpenChange={open => { if (!open) onClose() }}>
      <DialogPanel side="right" mobile="fullscreen" title={t('proxyModels')} icon={<Layers size={19} />} closeLabel={t('close')}>
        <ResourceStatus state={resource.state} t={t} />
        <ul className="gateway-list">{models.map((model, index) => <li className="gateway-list-item" key={model.id ?? index}>{model.id ?? model.name ?? String(model)}</li>)}</ul>
      </DialogPanel>
    </Dialog>
  }

  function Credentials({ source, t, query }) {
    const resource = useManagement(source, 'credentials')
    const [connecting, setConnecting] = useState(false)
    const [models, setModels] = useState(null)
    const [error, setError] = useState(false)
    const fileInput = useRef(null)
    const rows = (Array.isArray(resource.state.value?.files) ? resource.state.value.files : []).map((item, index) => ({
      ...item, name: item?.name ?? item?.id ?? String(index),
    }))
    const needle = query.trim().toLocaleLowerCase()
    const filtered = needle ? rows.filter(row => [row?.name, row?.label, row?.id, row?.provider].some(value =>
      String(value ?? '').toLocaleLowerCase().includes(needle))) : rows
    async function run(method, path, options) {
      try { setError(false); const value = await invoke(source, method, path, options); resource.refresh(); return value }
      catch { setError(true); throw new Error('Operation failed') }
    }
    async function upload(event) {
      const file = event.target.files?.[0]
      event.target.value = ''
      if (!file || file.size > 2 * 1024 * 1024) { if (file) setError(true); return }
      const bytes = new Uint8Array(await file.arrayBuffer())
      await run('POST', 'credentials', { file: { name: file.name, type: 'application/json', base64: encodeFile(bytes) } }).catch(() => {})
    }
    return <div className="gateway-management-content">
      <PageToolbar align="end" className="gateway-toolbar gateway-toolbar-end">
        <input className="model-services-sr-only" type="file" accept=".json,application/json" ref={fileInput} onChange={upload} />
        <Button type="button" size="icon" variant="outline" title={t('proxyImport')} aria-label={t('proxyImport')} onClick={() => fileInput.current?.click()}><Upload size={18} /></Button>
        <Button type="button" size="icon" title={t('gatewaySubscription')} aria-label={t('gatewaySubscription')} onClick={() => setConnecting(true)}><Plus size={18} /></Button>
      </PageToolbar>
      <ResourceStatus state={resource.state} t={t} />
      {error && <StatusMessage kind="error">{t('proxyOperationFailed')}</StatusMessage>}
      {resource.state.value && (!filtered.length ? <Empty icon={KeyRound} title={t(needle ? 'gatewayNoMatches' : 'proxyNoAccounts')} detail="" /> :
        <ul className="gateway-cards" tabIndex={0}>{filtered.map(row => {
          const actions = [
            { label: t('proxyModels'), icon: Layers, primary: true, run: () => setModels(row) },
            { label: t(row.disabled ? 'proxyEnable' : 'proxyDisable'), icon: Shield, primary: true,
              run: () => run('PATCH', 'credentials/status', { body: { name: row.name, disabled: !row.disabled } }).catch(() => {}) },
            { label: t('proxyRefresh'), icon: Activity, run: () => run('POST', 'credentials/refresh', { body: { name: row.name } }).catch(() => {}) },
            { label: t('proxyVerify'), icon: Shield, run: () => run('POST', 'credentials/verify', { body: { name: row.name } }).catch(() => {}) },
            { label: t('proxyDownload'), icon: Download, disabled: row.runtime_only,
              run: async () => { const result = await run('GET', 'credentials/download', { query: { name: row.name }, format: 'bytes' }).catch(() => null)
                if (result) downloadBytes(result.result, row.name, result.contentType) } },
          ]
          return <GatewayRow card key={row.name} item={row} t={t} actions={actions} deleteLabel={t('proxyDelete')} deleteDetail={t('proxyDeleteDetail')}
            onDelete={row.runtime_only ? undefined : () => run('DELETE', 'credentials', { query: { name: row.name } })}>
            <div className="gateway-compact-content"><div className="gateway-upstream-header">
              <span className="gateway-item-icon"><KeyRound size={19} aria-hidden="true" /></span>
              <div className="gateway-upstream-title"><strong title={row.label ?? row.name}>{row.label ?? row.name}</strong>
                <span className="gateway-badge" data-enabled={!row.disabled && !row.unavailable}>{t(row.disabled ? 'gatewayDisabledState' : row.unavailable ? 'proxyUnavailable' : 'gatewayEnabledState')}</span></div>
            </div><div className="gateway-upstream-content"><div className="gateway-item-meta">{row.provider ?? '—'}</div></div></div>
          </GatewayRow>
        })}</ul>)}
      {connecting && <SubscriptionDialog source={source} onClose={() => { setConnecting(false); resource.refresh() }} t={t} />}
      {models && <ModelsDialog source={source} item={models} onClose={() => setModels(null)} t={t} />}
    </div>
  }

  function TreeEditor({ node, change, onRandomFailure, t, locale, rootLabel, depth = 0 }) {
    const [adding, setAdding] = useState(false)
    const [field, setField] = useState('')
    const icon = <Settings size={16} aria-hidden="true" />
    if (node.kind === 'object' || node.kind === 'array') {
      const add = () => {
        let item
        const name = node.kind === 'object' ? field.trim() : String(node.children.length + 1)
        if (node.kind === 'object' && (!name || node.children.some(child => child.name === name))) return true
        try {
          let sample = node.kind === 'object' ? '' : node.children[0] ? emptyValue(node.children[0]) : ''
          if (node.kind === 'array' && !node.children.length && (node.name === 'keys' || node.parents.includes('api-keys'))) {
            sample = node.name === 'keys' ? { 'api-key': '' } : { name: '', 'base-url': '', keys: [{ 'api-key': '' }] }
          }
          item = makeNode(sample, name, [...node.parents, node.name])
        } catch { onRandomFailure(); return false }
        change(node.id, current => {
          if (current.kind !== node.kind || current.kind === 'object' && current.children.some(child => child.name === name)) return
          current.children.push(item)
        })
        return true
      }
      return <details className="gateway-tree-group" open={depth === 0 || undefined}>
        <summary><Layers size={16} aria-hidden="true" />{depth === 0 && rootLabel ? rootLabel : (fieldNames[node.name]?.[locale.startsWith('zh') ? 0 : 1] ?? node.name) || t('proxyConfig')}
          <ChevronDown className="gateway-group-chevron" size={16} aria-hidden="true" /></summary>
        <div className="gateway-tree-children">{node.children.map(child => <div className="gateway-tree-item" key={child.id}>
          <TreeEditor node={child} change={change} onRandomFailure={onRandomFailure} t={t} locale={locale} depth={depth + 1} />
          {node.kind === 'array' && <Button type="button" size="icon" variant="ghost" aria-label={t('proxyRemoveItem')} title={t('proxyRemoveItem')}
            onClick={() => change(node.id, current => { current.children = current.children.filter(item => item.id !== child.id) })}><Trash size={16} /></Button>}
        </div>)}
          {adding && node.kind === 'object' && <label><span>{icon}{t('proxyFieldName')}</span><input value={field} onChange={event => setField(event.target.value)} /></label>}
          <Button type="button" size="icon" variant="ghost" aria-label={t(node.kind === 'array' ? 'proxyAddItem' : 'proxyAddField')}
            title={t(node.kind === 'array' ? 'proxyAddItem' : 'proxyAddField')} onClick={() => {
              if (node.kind === 'object' && !adding) { setAdding(true); return }
              if (add()) { setField(''); setAdding(false) } }}><Plus size={16} /></Button>
        </div>
      </details>
    }
    if (node.kind === 'boolean') return <label className="gateway-check"><input type="checkbox" checked={node.value}
      onChange={event => { const value = event.target.checked; change(node.id, current => { current.value = value }) }} />{fieldNames[node.name]?.[locale.startsWith('zh') ? 0 : 1] ?? node.name}</label>
    return <div className="gateway-tree-value"><label><span>{icon}{(fieldNames[node.name]?.[locale.startsWith('zh') ? 0 : 1] ?? node.name) || t('proxyFieldValue')}</span><input type={node.kind === 'secret' ? 'password' : node.kind === 'number' ? 'number' : 'text'}
      autoComplete={node.kind === 'secret' ? 'new-password' : undefined} value={node.value ?? ''}
      onChange={event => { const value = event.target.value; change(node.id, current => {
        current.value = current.kind === 'number' ? Number(value) : value; if (current.kind === 'null') current.kind = 'string'
      }) }} /></label>
      {node.kind === 'secret' && node.original && <label className="gateway-check"><input type="checkbox" checked={node.clear}
        onChange={event => { const value = event.target.checked; change(node.id, current => { current.clear = value }) }} />{t('proxyClearSecret')}</label>}
    </div>
  }

  function ConfigEditor({ source, section, value, initialTree, onClose, onSaved, t, locale }) {
    const form = useId()
    const [tree, setTree] = useState(() => initialTree)
    const [pending, setPending] = useState(false)
    const [error, setError] = useState('')
    const initial = useRef(JSON.stringify(value))
    function change(id, action) { setTree(current => editNode(current, id, action)) }
    async function save(event) {
      event.preventDefault()
      if (pending) return
      setPending(true); setError('')
      try {
        uid()
        const latest = await invoke(source, 'GET', 'config/' + section)
        if (JSON.stringify(latest.result) !== initial.current) { setError('proxyConflict'); return }
        uid()
        await invoke(source, 'PUT', 'config/' + section, { body: nodeValue(tree) }); onSaved()
      } catch (error) { setError(operationError(error)) } finally { setPending(false) }
    }
    const title = sectionNames[section]?.[locale.startsWith('zh') ? 0 : 1] ?? section
    return <Dialog open onOpenChange={open => { if (!open && !pending) onClose() }}>
      <DialogPanel side="right" mobile="fullscreen" title={title} icon={<Settings size={19} />} closeLabel={t('close')} closeDisabled={pending}
        footer={<Button type="submit" form={form} disabled={pending}>{t('gatewaySave')}</Button>}>
        <form className="gateway-form" id={form} onSubmit={save}><TreeEditor node={tree} change={change} onRandomFailure={() => setError('proxyOperationFailed')} t={t} locale={locale} rootLabel={title} />
          {error && <StatusMessage kind="error">{t(error)}</StatusMessage>}</form>
      </DialogPanel>
    </Dialog>
  }

  function Configuration({ source, t, locale }) {
    const resource = useManagement(source, 'config')
    const [editing, setEditing] = useState(null)
    const [randomError, setRandomError] = useState(false)
    const value = resource.state.value
    function openEditor(section) {
      try { setEditing({ section, tree: makeNode(value[section], section) }); setRandomError(false) }
      catch { setRandomError(true) }
    }
    return <div className="gateway-management-content"><ResourceStatus state={resource.state} t={t} />
      {randomError && <StatusMessage kind="error">{t('proxyOperationFailed')}</StatusMessage>}
      {isObject(value) && <ul className="gateway-list" tabIndex={0}>{Object.keys(value).map(section => <GatewayRow key={section} item={{ name: sectionNames[section]?.[locale.startsWith('zh') ? 0 : 1] ?? section }} t={t}
        onEdit={() => openEditor(section)}><span className="gateway-item-icon"><Settings size={19} /></span>
        <div className="gateway-item-main"><div className="gateway-item-title"><strong>{sectionNames[section]?.[locale.startsWith('zh') ? 0 : 1] ?? section}</strong></div></div>
      </GatewayRow>)}</ul>}
      {editing && <ConfigEditor key={editing.section} source={source} section={editing.section} value={value[editing.section]} initialTree={editing.tree} t={t} locale={locale}
        onClose={() => setEditing(null)} onSaved={() => { setEditing(null); resource.refresh() }} />}
    </div>
  }

  function Extensions({ source, t, tab, onTabChange }) {
    const installed = useManagement(source, 'plugins')
    const store = useManagement(source, 'plugins/store')
    const [error, setError] = useState(false)
    const list = Array.isArray(installed.state.value?.plugins) ? installed.state.value.plugins : []
    const available = Array.isArray(store.state.value?.plugins) ? store.state.value.plugins :
      Array.isArray(store.state.value?.items) ? store.state.value.items : []
    async function run(method, path) {
      try { setError(false); await invoke(source, method, path, method === 'POST' ? { body: {} } : {}); installed.refresh(); store.refresh() }
      catch { setError(true); throw new Error('Operation failed') }
    }
    const row = (item, install) => {
      const id = String(item.id ?? item.name ?? '')
      if (!/^[A-Za-z0-9._~-]{1,128}$/.test(id)) return null
      return <GatewayRow card key={(install ? 'store-' : 'installed-') + id} item={{ ...item, name: id }} t={t}
        actions={install ? [{ label: t('proxyInstall'), icon: Download, primary: true, run: () => run('POST', `plugins/store/${id}/install`).catch(() => {}) }] : []}
        onDelete={install ? undefined : () => run('DELETE', 'plugins/' + id)} deleteLabel={t('proxyRemoveExtension')} deleteDetail={t('proxyRemoveExtensionDetail')}>
        <div className="gateway-compact-content"><div className="gateway-upstream-header">
          <span className="gateway-item-icon"><Layers size={19} aria-hidden="true" /></span>
          <div className="gateway-upstream-title"><strong title={item.name ?? id}>{item.name ?? id}</strong></div>
        </div><div className="gateway-upstream-content"><div className="gateway-item-meta">{install ? t('proxyStore') : t('proxyInstalled')}</div></div></div></GatewayRow>
    }
    return <Tabs {...(onTabChange ? { value: tab, onValueChange: onTabChange } : { defaultValue: 'installed' })}
      className="gateway-management-content gateway-management-tabs">
      <TabsList variant="line">
        <TabsTrigger value="installed" icon={Layers}>{t('proxyInstalled')}</TabsTrigger>
        <TabsTrigger value="store" icon={Globe}>{t('proxyStore')}</TabsTrigger>
      </TabsList>
      {error && <StatusMessage kind="error">{t('proxyOperationFailed')}</StatusMessage>}
      <TabsContent value="installed" className="gateway-management-tab">
        <ResourceStatus state={installed.state} t={t} />
        {installed.state.value && (!list.length ? <Empty icon={Layers} title={t('proxyNoExtensions')} detail="" /> :
          <ul className="gateway-cards" tabIndex={0}>{list.map(item => row(item, false))}</ul>)}
      </TabsContent>
      <TabsContent value="store" className="gateway-management-tab">
        <ResourceStatus state={store.state} t={t} />
        {store.state.value && (!available.length ? <Empty icon={Layers} title={t('proxyNoExtensions')} detail="" /> :
          <ul className="gateway-cards" tabIndex={0}>{available.map(item => row(item, true))}</ul>)}
      </TabsContent>
    </Tabs>
  }

  function OperationDialog({ source, operation, onClose, t, locale }) {
    const [method, setMethod] = useState(operation[2])
    const [apiVersion, setApiVersion] = useState(operation[5] ?? 'v8')
    const [path, setPath] = useState(operation[3])
    const [parameters, setParameters] = useState('')
    const [body, setBody] = useState('')
    const [format, setFormat] = useState(operation[4] ?? 'json')
    const [file, setFile] = useState(null)
    const [result, setResult] = useState(null)
    const [pending, setPending] = useState(false)
    const [error, setError] = useState('')
    async function execute() {
      if (pending) return false
      const query = {}
      for (const line of parameters.split('\n').map(value => value.trim()).filter(Boolean)) {
        const index = line.indexOf('=')
        if (index < 1) { setError('proxyOperationFailed'); return false }
        query[line.slice(0, index)] = line.slice(index + 1)
      }
      let input
      if (body.trim()) {
        if (format === 'text') input = body
        else { try { input = JSON.parse(body) } catch { setError('proxyInvalidJson'); return false } }
      }
      setPending(true); setError('')
      try {
        const uploaded = file && { name: file.name, type: file.type || 'application/octet-stream', base64: encodeFile(new Uint8Array(await file.arrayBuffer())),
          ...(isObject(input) && { fields: input }) }
        const value = await invokeRaw(source, method, path.trim(), { query, ...(!file && input !== undefined && { body: input }),
          format, apiVersion, ...(uploaded && { file: uploaded }) })
        setResult(value)
        return value.status >= 200 && value.status < 300
      } catch (error) { setError(operationError(error)); return false } finally { setPending(false) }
    }
    return <Dialog open onOpenChange={open => { if (!open && !pending) onClose() }}>
      <DialogPanel side="right" mobile="fullscreen" title={operation[locale.startsWith('zh') ? 0 : 1]} icon={<Globe size={19} />}
        closeLabel={t('close')} closeDisabled={pending} footer={method === 'DELETE' ?
          <ConfirmAction label={t('proxyExecute')} confirmLabel={t('proxyExecute')} cancelLabel={t('gatewayCancel')} closeLabel={t('close')}
            detail={t('proxyConfirmDelete')} onConfirm={execute} /> :
          <Button type="button" disabled={pending} onClick={execute}>{t('proxyExecute')}</Button>}>
        <div className="gateway-form">
          <label><span><Server size={16} />{t('proxyApiVersion')}</span><Select icon={Server} aria-label={t('proxyApiVersion')} value={apiVersion} onChange={event => setApiVersion(event.target.value)}>
            <option value="v8">v8</option><option value="v0">v0</option></Select></label>
          <label><span><Globe size={16} />{t('proxyPath')}</span><input value={path} onChange={event => setPath(event.target.value)} /></label>
          <label><span><Activity size={16} />{t('proxyMethod')}</span><Select icon={Activity} aria-label={t('proxyMethod')} value={method} onChange={event => setMethod(event.target.value)}>
            {(apiVersion === 'v0' && operation[6] ? operation[6] : ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])
              .map(value => <option key={value} value={value}>{value}</option>)}</Select></label>
          <label><span><Layers size={16} />{t('proxyParameters')}</span><textarea rows={2} value={parameters} onChange={event => setParameters(event.target.value)} placeholder="name=value" /></label>
          {method !== 'GET' && <label><span><Settings size={16} />{t('proxyBody')}</span><textarea rows={5} value={body} onChange={event => setBody(event.target.value)} /></label>}
          {method !== 'GET' && (path.startsWith('credentials') || path === 'oauth/import' || path === 'config.yaml') &&
            <label className="gateway-upload"><Upload size={16} aria-hidden="true" /><span>{file?.name ?? t('proxyUpload')}</span>
              <input className="model-services-sr-only" type="file" aria-label={t('proxyUpload')} onChange={event => setFile(event.target.files?.[0] ?? null)} /></label>}
          <label><span><Layers size={16} />{t('proxyResultFormat')}</span><Select icon={Layers} aria-label={t('proxyResultFormat')} value={format} onChange={event => setFormat(event.target.value)}>
            <option value="json">JSON</option><option value="text">{t('proxyText')}</option><option value="bytes">{t('proxyFile')}</option>
          </Select></label>
          {error && <StatusMessage kind="error">{t(error)}</StatusMessage>}
          {result && <section className="gateway-operation-result"><strong>{t('proxyResult')} · {result.status}</strong>
            {format === 'bytes' || path === 'config.yaml' ? <Button type="button" variant="outline" onClick={() => downloadBytes(
              format === 'bytes' ? result.result : encodeFile(new TextEncoder().encode(result.result)), path.split('/').at(-1), result.contentType)}>
              <Download size={16} />{t('proxyDownloadResult')}</Button> : <pre>{typeof result.result === 'string'
                ? redactText(result.result).slice(0, 32768)
                : JSON.stringify(redact(result.result), null, 2).slice(0, 32768)}</pre>}
          </section>}
        </div>
      </DialogPanel>
    </Dialog>
  }

  function Operations({ source, t, locale, query, runtime = false }) {
    const [selected, setSelected] = useState(null)
    const [openGroups, setOpenGroups] = useState(() => [runtime ? 'runtime' : 'config'])
    const base = runtime ? operations.filter(item => /^(server|routing|observability|requests|models)\//.test(item[3])) : [...operations, ...legacyOperations]
    const items = base.filter(item => item.join(' ').toLowerCase().includes(query.toLowerCase()))
    const groups = runtime ? [{ key: 'runtime', label: t('proxyRuntime'), Icon: Activity, match: () => true }] : [
      { key: 'config', label: t('proxyConfig'), Icon: Settings, match: item => item[5] !== 'v0' && item[3].startsWith('config') && item[0] !== '自定义操作' },
      { key: 'accounts', label: t('proxyAccounts'), Icon: KeyRound, match: item => item[5] !== 'v0' && (/^(credentials|oauth)\//.test(item[3]) || item[3] === 'credentials') },
      { key: 'runtime', label: t('proxyRuntime'), Icon: Activity, match: item => item[5] !== 'v0' && /^(server|routing|observability|requests|models)\//.test(item[3]) },
      { key: 'extensions', label: t('proxyExtensions'), Icon: Layers, match: item => item[5] !== 'v0' && (item[3] === 'plugins' || item[3].startsWith('plugins/')) },
      { key: 'custom', label: t('proxyAll'), Icon: Globe, match: item => item[0] === '自定义操作' },
      { key: 'legacy', label: t('proxyLegacy'), Icon: Globe, match: item => item[5] === 'v0' },
    ]
    return <div className="gateway-management-content">
      <div className="gateway-operation-groups" tabIndex={0}>{groups.map(({ key, label, Icon, match }) => {
        const entries = items.filter(match)
        return entries.length > 0 && <details key={key} open={Boolean(query.trim()) || openGroups.includes(key)}
          onToggle={event => {
            if (query.trim()) return
            const open = event.currentTarget.open
            setOpenGroups(previous => open === previous.includes(key) ? previous : open ? [...previous, key] : previous.filter(group => group !== key))
          }} className="gateway-operation-group">
          <summary><Icon size={17} aria-hidden="true" />{label}<ChevronDown className="gateway-group-chevron" size={16} aria-hidden="true" /></summary>
          <ul>{entries.map(item => <li className="gateway-operation-row" key={item[0]}>
            <Button type="button" variant="ghost" onClick={() => setSelected(item)}><Icon size={16} />{item[locale.startsWith('zh') ? 0 : 1]}</Button>
          </li>)}</ul>
        </details>
      })}</div>
      {selected && <OperationDialog source={source} operation={selected} onClose={() => setSelected(null)} t={t} locale={locale} />}
    </div>
  }

  return function ProxyManagement({ view = 'accounts', source: embeddedSource, embedded = false, extensionTab, onExtensionTabChange }) {
    const { t, locale } = useTranslation()
    const overview = read('gateway/overview')
    const ready = Boolean(overview.state.value?.available && overview.state.value?.canManage)
    const upstreams = read('gateway/upstreams', ready)
    const [operationQuery, setOperationQuery] = useState('')
    const [accountQuery, setAccountQuery] = useState('')
    const [sourceId, setSourceId] = useState(() => {
      try { return sessionStorage.getItem('cordiss.model.proxy') ?? '' } catch { return '' }
    })
    const sources = (upstreams.state.value?.upstreams ?? []).filter(item => item.provider === 'cli-proxy' && item.hasManagementCredential && item.enabled)
    const source = embedded ? embeddedSource : sources.find(item => item.id === sourceId) ?? sources[0]
    useEffect(() => { if (source && source.id !== sourceId) setSourceId(source.id) }, [source?.id, sourceId])
    return <div className={embedded ? 'gateway-page gateway-management-embedded' : 'gateway-page gateway-resource-page'}>
      {overview.state.phase === 'unavailable' && <StatusMessage kind="error">{t('gatewayUnavailable')}</StatusMessage>}
      {overview.state.value && !overview.state.value.canManage && <StatusMessage kind="error">{t('gatewayNoPermission')}</StatusMessage>}
      {ready && upstreams.state.value && !source && <Empty icon={Server} title={t('proxyNoSources')} detail="" />}
      {ready && source && <>
        {(!embedded || ['runtime', 'all', 'accounts'].includes(view)) && <PageToolbar className="gateway-toolbar gateway-management-source">{!embedded && <Select icon={Server} aria-label={t('proxySelect')} value={source.id} onChange={event => {
          setSourceId(event.target.value)
          try { sessionStorage.setItem('cordiss.model.proxy', event.target.value) } catch { /* current view still updates */ }
        }}>
          {sources.map(item => <option key={item.id} value={item.id}>{item.managed && item.name === '本机订阅代理' ? t('gatewayManagedType') : item.name}</option>)}</Select>}
          {(view === 'runtime' || view === 'all') && <SearchBox className="gateway-operation-search"
            label={t('proxySearchOperations')} value={operationQuery} onChange={setOperationQuery} />}
          {view === 'accounts' && <SearchBox className="gateway-operation-search"
            label={t('proxySearchAccounts')} value={accountQuery} onChange={setAccountQuery} />}
        </PageToolbar>}
        {view === 'accounts' ? <Credentials source={source} t={t} query={accountQuery} />
          : view === 'config' ? <Configuration source={source} t={t} locale={locale} />
            : view === 'extensions' ? <Extensions source={source} t={t} tab={embedded ? extensionTab : undefined}
              onTabChange={embedded ? onExtensionTabChange : undefined} />
              : <Operations source={source} t={t} locale={locale} query={operationQuery} runtime={view === 'runtime'} />}
      </>}
    </div>
  }
}
