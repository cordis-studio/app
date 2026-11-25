import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { createProxyManagementPage, managementMessages } from './gateway-management.jsx'

const h = React.createElement
const DialogContext = React.createContext(() => {})
const Button = ({ children, size, variant, ...props }) => h('button', props, children)
const ui = {
  Button,
  Dialog: ({ open, onOpenChange, children }) => open ? h(DialogContext.Provider, { value: onOpenChange }, children) : null,
  DialogPanel: ({ title, closeLabel, footer, children }) => {
    const close = React.useContext(DialogContext)
    return h('section', { role: 'dialog', 'aria-label': title }, h('button', { type: 'button', onClick: () => close(false) }, closeLabel), children, footer)
  },
  Select: ({ icon, children, ...props }) => h('select', props, children),
  StatusMessage: ({ children }) => h('div', { role: 'status' }, children),
  Tabs: ({ children }) => h('div', null, children), TabsContent: ({ children }) => h('div', null, children),
  TabsList: ({ children }) => h('div', null, children), TabsTrigger: ({ children }) => h('button', null, children),
  ConfirmAction: () => null,
}
const Icon = () => null
const icons = Object.fromEntries(['Activity', 'AlertCircle', 'ChevronDown', 'Download', 'Globe', 'KeyRound', 'Layers', 'Plus', 'Server', 'Settings', 'Shield', 'Trash', 'Upload'].map(name => [name, Icon]))
const source = { id: 'synthetic-proxy', name: 'Synthetic proxy', provider: 'cli-proxy', enabled: true, hasManagementCredential: true }
const fixture = window.__fixture = { writes: [], routing: { strategy: 'round-robin', retry: 1 }, flipAfterRead: false }
async function request(_path, { body }) {
  if (body.method === 'GET' && body.path === 'config') return { status: 200, result: { routing: fixture.routing } }
  if (body.method === 'GET' && body.path === 'config/routing') {
    if (fixture.flipAfterRead) {
      fixture.flipAfterRead = false
      Object.defineProperty(window, 'crypto', { configurable: true, value: { getRandomValues() { throw new Error('synthetic RNG failure') } } })
    }
    return { status: 200, result: fixture.routing }
  }
  if (body.method === 'PUT' && body.path === 'config/routing') {
    fixture.writes.push(structuredClone(body.body)); fixture.routing = body.body
    return { status: 200, result: { status: 'ok' } }
  }
  return { status: 200, result: {} }
}
function useRevalidatedResource(load) {
  const [state, setState] = React.useState({ phase: 'loading' }), [revision, revise] = React.useState(0)
  React.useEffect(() => {
    let active = true
    load().then(value => { if (active) setState({ phase: 'ready', value }) }, () => { if (active) setState({ phase: 'unavailable' }) })
    return () => { active = false }
  }, [load, revision])
  return { state, refresh: () => revise(value => value + 1) }
}
function read(path) {
  if (path === 'gateway/overview') return { state: { phase: 'ready', value: { available: true, canManage: true } } }
  return { state: { phase: 'ready', value: { upstreams: [source] } } }
}
const messages = { ...managementMessages['zh-CN'], gatewaySave: '保存', close: '关闭', gatewayLoading: '正在加载' }
const Management = createProxyManagementPage({ React, ui, icons, useTranslation: () => ({ t: key => messages[key] ?? key, locale: 'zh-CN' }),
  useRevalidatedResource, request, read,
  GatewayRow: ({ onEdit, children }) => h('li', null, children, h('button', { type: 'button', onClick: onEdit }, '编辑')),
  Empty: () => null, SubscriptionDialog: () => null, SearchBox: () => null })
createRoot(document.getElementById('root')).render(h(Management, { view: 'config' }))
