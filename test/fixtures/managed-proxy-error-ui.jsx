import React, { useCallback, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import * as icons from 'lucide-react'
import { createProxyManagementPage, managementMessages } from '../../plugins/model-services/gateway-management.jsx'

const source = { id: 'synthetic-managed', provider: 'cli-proxy', managed: true, enabled: true, hasManagementCredential: true }
const config = { server: { host: '127.0.0.1', port: 12345, tls: { enable: true, cert: 'synthetic', key: 'synthetic' } } }
const state = { mode: 'config', requests: [] }
const t = key => managementMessages['zh-CN'][key] ?? ({ gatewaySave: '保存', close: '关闭', gatewayCancel: '取消', gatewayLoading: '加载' })[key] ?? key
async function request(_path, options = {}) {
  const input = options.body ?? {}; state.requests.push({ path: input.path, method: input.method })
  if (input.method === 'GET' && input.path === 'config') return { status: 200, result: structuredClone(config) }
  if (input.method === 'GET' && input.path === 'config/server') return { status: 200, result: structuredClone(config.server) }
  const error = new Error('synthetic response')
  error.code = input.path === 'oauth/auth-url' ? 'managed_oauth_use_subscription' : 'managed_proxy_protected_field'
  throw error
}
function useResource(callback) {
  const [value, setValue] = useState({ phase: 'loading' })
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    let active = true; const controller = new AbortController()
    Promise.resolve(callback(controller.signal)).then(result => { if (active) setValue({ phase: 'ready', value: result }) })
      .catch(() => { if (active) setValue({ phase: 'unavailable' }) })
    return () => { active = false; controller.abort() }
  }, [callback, revision])
  return { state: value, refresh: () => setRevision(count => count + 1) }
}
const Button = React.forwardRef(function Button({ children, variant, size, asChild, ...props }, ref) { return <button ref={ref} {...props}>{children}</button> })
const ui = { Button, Dialog: ({ open, children }) => open ? <div role="dialog">{children}</div> : null,
  DialogPanel: ({ title, footer, children }) => <section aria-label={title}><h2>{title}</h2>{children}{footer}</section>,
  Select: ({ icon, children, ...props }) => <select {...props}>{children}</select>,
  StatusMessage: ({ children }) => <p role="alert">{children}</p>,
  PageToolbar: ({ children }) => <div>{children}</div>, ConfirmAction: ({ label, onConfirm }) => <button onClick={onConfirm}>{label}</button>,
  Tabs: ({ children }) => <div>{children}</div>, TabsList: ({ children }) => <div>{children}</div>,
  TabsTrigger: ({ children }) => <button>{children}</button>, TabsContent: ({ children }) => <div>{children}</div> }
const read = path => ({ state: { phase: 'ready', value: path === 'gateway/overview' ? { available: true, canManage: true } : { upstreams: [source] } } })
const GatewayRow = ({ item, onEdit, children }) => <li>{children}<button onClick={onEdit}>{'编辑' + item.name}</button></li>
const Empty = ({ title }) => <p>{title}</p>
const SearchBox = ({ label, value, onChange }) => <label>{label}<input value={value} onChange={event => onChange(event.target.value)} /></label>
const View = createProxyManagementPage({ React, ui, icons, useTranslation: () => ({ t, locale: 'zh-CN' }),
  useRevalidatedResource: useResource, request, read, GatewayRow, Empty, SubscriptionDialog: () => null, SearchBox })
function Fixture() {
  const [view, setView] = useState('config')
  state.setView = setView
  return <View view={view} source={source} embedded />
}
window.fixture = state
createRoot(document.getElementById('root')).render(<Fixture />)
