import { StrictMode, useEffect, useState, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter, Link, useLocation } from 'react-router-dom'
import { createBrowserRegistry } from '../../browser/registry.mjs'
import { createBrowserPluginLoader, fetchLocalPlugins } from '../../host/browser-loader.mjs'
import { connectBrowserPluginHmr } from '../../host/dev-browser.mjs'
import { PluginPanels, PluginRouteOutlet, usePluginComponent, usePluginNavigation } from '../../host/react-bindings.mjs'
import { createLocaleStore } from '../../shared/i18n.mjs'
import { ResourceTable, SchemaForm, StoragePicker } from './ui.jsx'

async function start() {
  const localeStore = createLocaleStore({ locale: 'zh-CN' })
  const registry = await createBrowserRegistry({
    localeStore,
    hostScopes: [{ id: 'settings.integrations', path: '/settings/integrations', allow: ['sdk-example'] }],
    hostContainers: [{ id: 'settings', scope: 'settings.integrations' }],
    reservedPaths: ['/', '/settings', '/ui'],
  })
  const loader = createBrowserPluginLoader({ registry })
  const [example] = await fetchLocalPlugins()
  const token = globalThis.__cordissFixtureDevToken
  if (!token) await loader.mount(example)

  function SharedUiDemo() {
    const [page, setPage] = useState(1)
    const [filter, setFilter] = useState('')
    const [value, setValue] = useState({})
    const [submitted, setSubmitted] = useState('')
    const [selected, select] = useState()
    return <>
      <ResourceTable rows={[{ id: String(page), value: filter || '示例数据' }]} rowKey={row => row.id}
        columns={[{ id: 'value', header: '结果', render: row => row.value + ' ' + row.id }]}
        emptyLabel="没有结果" filter={{ label: '筛选', value: filter, onChange: setFilter }}
        pagination={{ page, pageSize: 1, total: 2, onPageChange: setPage, previousLabel: '上一页', nextLabel: '下一页' }} />
      <SchemaForm schema={{
        type: 'object', properties: { name: { type: 'string', title: '名称' }, amount: { type: 'integer', title: '数量' } },
        required: ['name', 'amount'],
      }} value={value} onChange={setValue} submitLabel="提交" onSubmit={data => setSubmitted(JSON.stringify(data))} />
      <output aria-label="提交结果">{submitted}</output>
      <StoragePicker label="存储" items={[{ id: 'opaque-id', name: '文件', kind: 'file' }]}
        emptyLabel="没有文件" selectedId={selected} onSelect={select} />
    </>
  }

  function Fixture() {
    const [canRead, setCanRead] = useState(true)
    const [error, setError] = useState()
    const [devError, setDevError] = useState()
    const [hostState, setHostState] = useState('')
    const locale = useSyncExternalStore(localeStore.subscribe, localeStore.getSnapshot)
    useEffect(() => {
      if (!token) return
      const development = connectBrowserPluginHmr({
        enabled: true, token, loader, onError: error => setDevError(error.message),
      })
      return () => { void development.dispose() }
    }, [])
    const { pathname } = useLocation()
    const mayAccess = permission => canRead && permission === 'example:read'
    const menu = usePluginNavigation(registry, mayAccess)
    const reusable = usePluginComponent(registry, 'sdk-example:counter', '1.0.0', mayAccess)
    function run(operation) {
      setError(undefined)
      return Promise.resolve().then(operation).catch(failure => setError(failure.message))
    }
    return <main>
      <nav>
        <Link to="/settings">设置</Link>{' '}
        <Link to="/ui">公共表单</Link>{' '}
        {menu.map(item => <Link key={item.id} to={item.href}>{item.label}</Link>)}
      </nav>
      <select aria-label="Language" value={locale} onChange={event => localeStore.setLocale(event.currentTarget.value)}>
        <option value="zh-CN" lang="zh-CN">简体中文</option>
        <option value="en" lang="en">English</option>
      </select>
      <button type="button" onClick={() => setCanRead(!canRead)}>切换访问</button>
      <button type="button" onClick={() => run(() => loader.unmount(example.manifest.id))}>停用示例</button>
      <button type="button" onClick={() => run(() => loader.mount(example))}>恢复示例</button>
      {token && (
        <>
          <label>宿主输入<input value={hostState} onChange={event => setHostState(event.target.value)} /></label>
          <output aria-label="热更新状态">{devError}</output>
        </>
      )}
      <output aria-label="可复用组件">{reusable.status}</output>
      {error && <p role="alert">{error}</p>}
      {pathname === '/settings' && <PluginPanels registry={registry} container="host:settings" mayAccess={mayAccess} />}
      {pathname === '/ui' && <SharedUiDemo />}
      {pathname.startsWith('/app/plugins/') && <PluginRouteOutlet registry={registry} path={pathname} mayAccess={mayAccess}
        fallback={status => <p role="status">{status}</p>} />}
    </main>
  }

  const app = <BrowserRouter><Fixture /></BrowserRouter>
  createRoot(document.getElementById('root')).render(token ? app : <StrictMode>{app}</StrictMode>)
}

start().catch(error => {
  console.error(error)
  document.getElementById('root').textContent = error.message
})
