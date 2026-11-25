import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context, FiberState } from 'cordis'
import { memo } from 'react'
import { createBrowserRegistry } from '../browser/registry.mjs'
import { defineBrowserPlugin } from '../sdk/browser.mjs'
import { SDK_VERSION } from '../sdk/manifest.mjs'
import { createLocaleStore } from '../shared/i18n.mjs'

const Page = () => null
const Container = ({ children }) => children
const Widget = memo(Page)
const yes = () => true

function manifest(id, options = {}) {
  return {
    id, version: '1.0.0', sdkVersion: SDK_VERSION, entries: { browser: 'dist/browser.mjs' }, ...options,
  }
}

function plugin(apply) {
  return defineBrowserPlugin({
    inject: ['platformBrowser'],
    apply(ctx) {
      return apply(ctx.platformBrowser, ctx)
    },
  })
}

async function registryFor(t, options) {
  const registry = await createBrowserRegistry(options)
  t.after(() => registry.dispose())
  return registry
}

test('stages contributions during startup, projects navigation and withdraws effects on stop', async t => {
  const registry = await registryFor(t)
  const registered = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const revisions = []
  const unsubscribe = registry.subscribe(() => revisions.push(registry.getSnapshot().revision))
  let disposed = 0
  const definition = plugin(async ui => {
    ui.route({ id: 'dashboard', path: '', component: Page })
    ui.menu({ id: 'main', route: 'dashboard', label: 'Dashboard' })
    ui.onDispose(() => { disposed++ })
    registered.resolve()
    await finish.promise
  })
  const mounting = registry.mount(manifest('sample'), definition)
  await registered.promise
  assert.deepEqual(registry.resolve('/app/plugins/sample'), { status: 'not-found' })
  assert.deepEqual(registry.navigation(), [])
  await assert.rejects(registry.mount(manifest('sample'), definition), /already mounted/)
  finish.resolve()
  const stop = await mounting
  assert.equal(registry.resolve('/app/plugins/sample/').route.component, Page)
  assert.deepEqual(registry.navigation().map(entry => entry.href), ['/app/plugins/sample'])
  assert.equal(registry.getSnapshot(), registry.getSnapshot())
  const stopping = stop()
  assert.deepEqual(registry.navigation(), [])
  assert.deepEqual(registry.resolve('/app/plugins/sample'), { status: 'not-found' })
  await Promise.all([stopping, stop(), registry.unmount('sample')])
  assert.equal(disposed, 1)
  assert.ok(revisions.length > 0 && revisions.every((value, i) => i === 0 || value > revisions[i - 1]))
  unsubscribe()
  const observed = revisions.length
  await (await registry.mount(manifest('sample'), definition))()
  assert.equal(revisions.length, observed)
})

test('projects child menus only for callers who can access the module and withdraws them with the parent', async t => {
  const localeStore = createLocaleStore({ locale: 'zh-CN' })
  const registry = await registryFor(t, { localeStore })
  const permissions = ['reports:access', 'reports:history']
  let stopParent
  const definition = defineBrowserPlugin({
    inject: ['platformBrowser'],
    messages: { 'zh-CN': { history: '历史记录' }, en: { history: 'History' } },
    apply({ platformBrowser: browser }) {
      browser.route({ id: 'home', path: 'home', component: Page, permissions: ['reports:access'] })
      browser.route({ id: 'history', path: 'history', component: Page, permissions: ['reports:history'] })
      stopParent = browser.menu({ id: 'primary', route: 'home', label: 'Reports', icon: Widget })
      browser.menu({
        id: 'history', route: 'history', parent: 'primary', label: { key: 'history', fallback: 'History' },
      })
    },
  })
  await registry.mount(manifest('reports', { permissions }), definition, { permissions })

  const parent = { id: 'reports:primary', href: '/app/plugins/reports/home', label: 'Reports', icon: Widget }
  const child = {
    id: 'reports:history', href: '/app/plugins/reports/history', label: '历史记录',
    icon: undefined, parentHref: parent.href,
  }
  const historyOnly = permission => permission === 'reports:history'
  assert.equal(registry.resolve(child.href, historyOnly).status, 'ready')
  assert.deepEqual(registry.navigation(historyOnly), [])
  assert.deepEqual(registry.navigation(permission => permission === 'reports:access'), [parent])
  assert.deepEqual(registry.navigation(yes), [parent, child])

  localeStore.setLocale('en')
  assert.deepEqual(registry.navigation(yes), [parent, { ...child, label: 'History' }])
  await stopParent()
  assert.deepEqual(registry.navigation(yes), [])
  assert.equal(registry.resolve(child.href, yes).status, 'ready')
})

test('projects localized child groups and one permission-filtered default', async t => {
  const localeStore = createLocaleStore({ locale: 'zh-CN' })
  const registry = await registryFor(t, { localeStore })
  const definition = defineBrowserPlugin({
    inject: ['platformBrowser'],
    messages: { 'zh-CN': { group: '网关' }, en: { group: 'Gateway' } },
    apply({ platformBrowser: browser }) {
      browser.container({ id: 'root', path: '', component: Container })
      browser.menu({ id: 'root', route: 'root', label: 'Root' })
      browser.route({ id: 'overview', path: 'overview', component: Page, permissions: ['reports:read'] })
      browser.menu({ id: 'overview', route: 'overview', parent: 'root', label: 'Overview',
        group: { key: 'group', fallback: 'Gateway' }, isDefault: true })
      browser.route({ id: 'other', path: 'other', component: Page })
      assert.throws(() => browser.menu({ id: 'other', route: 'other', parent: 'root', label: 'Other', isDefault: true }),
        /already has a default/)
    },
  })
  await registry.mount(manifest('grouped', { permissions: ['reports:read'] }), definition, { permissions: ['reports:read'] })
  assert.deepEqual(registry.navigation(() => false).map(menu => menu.id), ['grouped:root'])
  assert.deepEqual(registry.navigation(yes).map(({ group, isDefault }) => [group, isDefault]), [[undefined, undefined], ['网关', true]])
  localeStore.setLocale('en')
  assert.equal(registry.navigation(yes)[1].group, 'Gateway')
})

test('requires a local primary parent and a distinct navigation route for child menus', async t => {
  const registry = await registryFor(t)
  await registry.mount(manifest('owner'), plugin(browser => {
    browser.route({ id: 'index', path: '', component: Page })
    browser.menu({ id: 'primary', route: 'index', label: 'Owner' })
  }))

  await registry.mount(manifest('sample'), plugin(browser => {
    browser.route({ id: 'index', path: 'home', component: Page })
    browser.route({ id: 'logs', path: 'logs', component: Page })
    browser.route({ id: 'details', path: 'details', component: Page })
    assert.throws(() => browser.menu({
      id: 'foreign', route: 'logs', parent: 'owner:primary', label: 'Foreign',
    }), /Invalid browser parent menu ID/)
    assert.throws(() => browser.menu({
      id: 'foreign', route: 'logs', parent: 'primary', label: 'Foreign',
    }), /Browser primary menu is unavailable/)

    browser.menu({ id: 'primary', route: 'index', label: 'Sample' })
    assert.throws(() => browser.menu({
      id: 'duplicate', route: 'index', parent: 'primary', label: 'Duplicate',
    }), /different route from its parent/)
    browser.menu({ id: 'logs', route: 'logs', parent: 'primary', label: 'Logs' })
    assert.throws(() => browser.menu({
      id: 'nested', route: 'details', parent: 'logs', label: 'Nested',
    }), /Browser primary menu is unavailable/)
    assert.throws(() => browser.menu({
      id: 'duplicate', route: 'logs', label: 'Duplicate',
    }), /unique navigation route/)
    browser.menu({ id: 'details', route: 'details', label: 'Details' })
    assert.throws(() => browser.menu({
      id: 'duplicate', route: 'details', parent: 'primary', label: 'Duplicate',
    }), /unique navigation route/)
  }))

  assert.deepEqual(registry.navigation().map(entry => entry.id), [
    'owner:primary', 'sample:primary', 'sample:logs', 'sample:details',
  ])
})

test('projects optional route and container headings through live plugin localization', async t => {
  const localeStore = createLocaleStore({ locale: 'zh-CN' })
  const registry = await registryFor(t, { localeStore })
  let mounts = 0
  const definition = defineBrowserPlugin({
    inject: ['platformBrowser'],
    messages: {
      'zh-CN': { container: '工作区', report: '报告' },
      en: { container: 'Workspace', report: 'Report' },
    },
    apply({ platformBrowser: browser }) {
      mounts += 1
      browser.container({
        id: 'shell', path: '', component: Container,
        title: { key: 'container', fallback: 'Container' }, icon: Widget,
      })
      browser.route({
        id: 'report', path: 'report', component: Page,
        title: { key: 'report', fallback: 'Fallback report' }, icon: Page,
      })
      browser.route({ id: 'plain', path: 'plain', component: Page })
      browser.route({
        id: 'fallback', path: 'fallback', component: Page,
        title: { key: 'missing', fallback: 'Fallback title' },
      })
      assert.throws(() => browser.route({
        id: 'bad-title', path: 'bad-title', component: Page, title: '',
      }), /contribution label/)
      assert.throws(() => browser.route({
        id: 'bad-icon', path: 'bad-icon', component: Page, icon: 'invalid',
      }), /React component/)
    },
  })
  await registry.mount(manifest('reporting'), definition)
  const path = '/app/plugins/reporting/report'
  const chinese = registry.resolve(path)
  assert.equal(chinese.status, 'ready')
  assert.equal(chinese.route.title, '报告')
  assert.equal(chinese.route.icon, Page)
  assert.equal(chinese.containers[0].title, '工作区')
  assert.equal(chinese.containers[0].icon, Widget)

  const revision = registry.getSnapshot().revision
  localeStore.setLocale('en')
  const english = registry.resolve(path)
  assert.ok(registry.getSnapshot().revision > revision)
  assert.equal(mounts, 1)
  assert.equal(english.route.title, 'Report')
  assert.equal(english.route.icon, Page)
  assert.equal(english.route.component, chinese.route.component)
  assert.equal(english.containers[0].title, 'Workspace')
  assert.equal(english.containers[0].icon, Widget)

  const plain = registry.resolve('/app/plugins/reporting/plain').route
  assert.equal(Object.hasOwn(plain, 'title'), false)
  assert.equal(Object.hasOwn(plain, 'icon'), false)
  assert.equal(registry.resolve('/app/plugins/reporting/fallback').route.title, 'Fallback title')
})

test('projects nested delegated containers with inherited permissions and revokes dependent routes', async t => {
  const registry = await registryFor(t)
  const outerPermissions = ['devices:view', 'devices:list']
  const stopOwner = await registry.mount(manifest('owner', { permissions: outerPermissions }), plugin(ui => {
    ui.container({ id: 'devices', path: 'devices', component: Container, permissions: ['devices:view'] })
    ui.scope({
      id: 'owner.devices', path: 'devices', container: 'devices', allow: ['bridge'],
      delegate: ['bridge'], permissions: ['devices:list'],
    })
  }), { permissions: outerPermissions })
  await registry.mount(manifest('bridge', { routeScopes: ['owner.devices'] }), plugin(ui => {
    ui.container({ id: 'cloud', path: 'cloud', scope: 'owner.devices', component: Container })
    ui.scope({
      id: 'bridge.cloud', path: 'cloud', parent: 'owner.devices', container: 'cloud', allow: ['reader'],
    })
  }), { scopes: ['owner.devices'] })
  await registry.mount(manifest('reader', { routeScopes: ['bridge.cloud'] }), plugin(ui => {
    ui.route({ id: 'team', path: 'team', scope: 'bridge.cloud', component: Page })
    ui.menu({ id: 'main', route: 'team', label: 'Team' })
    ui.panel({ id: 'status', container: 'bridge:cloud', scope: 'bridge.cloud', component: Page, label: 'Status' })
    assert.throws(() => ui.panel({
      id: 'outer', container: 'owner:devices', scope: 'bridge.cloud', component: Page, label: 'Status',
    }), /does not grant this panel/)
  }), { scopes: ['bridge.cloud'] })
  const path = '/app/plugins/owner/devices/cloud/team'
  assert.deepEqual(registry.resolve(path), { status: 'forbidden' })
  assert.deepEqual(registry.resolve(path, permission => permission === 'devices:view'), { status: 'forbidden' })
  const result = registry.resolve(path, yes)
  assert.equal(result.status, 'ready')
  assert.deepEqual(result.containers.map(entry => entry.id), ['owner:devices', 'bridge:cloud'])
  assert.deepEqual(new Set(result.route.permissions), new Set(outerPermissions))
  assert.deepEqual(registry.navigation(), [])
  assert.deepEqual(registry.navigation(yes).map(entry => entry.href), [path])
  assert.deepEqual(registry.panels('bridge:cloud'), [])
  assert.deepEqual(registry.panels('bridge:cloud', yes).map(entry => entry.id), ['reader:status'])
  await stopOwner()
  assert.deepEqual(registry.resolve(path, yes), { status: 'not-found' })
  assert.deepEqual(registry.navigation(yes), [])
  assert.deepEqual(registry.panels('bridge:cloud', yes), [])
})

test('checks mount grants, namespace escapes, reserved paths and Cordis rollback', async t => {
  const registry = await registryFor(t, {
    reservedPaths: ['/settings/integrations/reserved'],
    hostScopes: [{ id: 'settings.integrations', path: '/settings/integrations', allow: ['guest', 'peer'] }],
    hostContainers: [{ id: 'settings', scope: 'settings.integrations' }],
  })
  const empty = plugin(() => {})
  await assert.rejects(registry.mount(manifest('guest'), empty, { scopes: ['settings.integrations'] }), /must be declared/)
  const grant = { scopes: ['settings.integrations'] }
  const guest = manifest('guest', { routeScopes: grant.scopes, permissions: ['tools:read'] })
  const broken = plugin(ui => {
    ui.route({ id: 'present', path: 'anything', component: Page })
    ui.menu({ id: 'visible', route: 'present', label: 'Rollback' })
    for (const path of ['../escape', '%2e%2e/escape', 'a//b', '/app/plugins/neighbor', 'a/:dynamic']) {
      assert.throws(() => ui.route({ id: 'bad', path, component: Page }), /Invalid browser path|escapes scope/)
    }
    assert.throws(() => ui.route({
      id: 'wrong', path: 'reserved', scope: 'settings.integrations', component: Page,
    }), /already registered/)
    assert.throws(() => ui.container({
      id: 'root', path: '', scope: 'settings.integrations', component: Container,
    }), /requires a narrower browser path/)
    assert.throws(() => ui.route({
      id: 'protected', path: 'protected', permissions: ['tools:read'], component: Page,
    }), /permission was not granted/)
    assert.throws(() => ui.scope({
      id: 'guest.child', parent: 'settings.integrations', path: 'child',
    }), /cannot be delegated/)
    assert.throws(() => ui.panel({
      id: 'settings', container: 'host:settings', label: 'Settings', component: Page,
    }), /explicit scope/)
    ui.route({ id: 'collision', path: 'anything/', component: Page })
  })
  await assert.rejects(registry.mount(guest, broken, grant), /path already registered/)
  assert.deepEqual(registry.navigation(yes), [])
  assert.deepEqual(registry.resolve('/app/plugins/guest/anything', yes), { status: 'not-found' })
  await assert.rejects(registry.mount(manifest('stranger', { routeScopes: grant.scopes }), plugin(ui => {
    ui.route({ id: 'outside', path: 'outside', scope: 'settings.integrations', component: Page })
  }), grant), /scope was not granted/)
  const stop = await registry.mount(guest, plugin(ui => {
    ui.route({ id: 'works', path: '/settings/integrations/device', scope: 'settings.integrations', component: Page })
    ui.panel({
      id: 'settings', container: 'host:settings', scope: 'settings.integrations', label: 'Settings', component: Page,
    })
  }), grant)
  const path = '/settings/integrations/device'
  assert.equal(registry.resolve(path).status, 'ready')
  assert.deepEqual(registry.panels('host:settings').map(entry => entry.id), ['guest:settings'])
  await assert.rejects(registry.mount(manifest('peer', { routeScopes: grant.scopes }), plugin(ui => {
    ui.route({ id: 'other', path: 'device/', scope: 'settings.integrations', component: Page })
  }), grant), /path already registered/)
  assert.equal(registry.resolve(path).route.id, 'guest:works')
  await stop()
  assert.deepEqual(registry.panels('host:settings'), [])
})

test('dashboard panels require their own scope and permissions and withdraw on revocation', async t => {
  const scope = 'dashboard.widgets'
  const permission = 'reports:read'
  const registry = await registryFor(t, {
    hostScopes: [{ id: scope, path: '/dashboard/widgets', allow: ['reports'] }],
    hostContainers: [{ id: 'dashboard', scope }],
  })
  const declaration = manifest('reports', { routeScopes: [scope], permissions: [permission] })
  const definition = plugin(ui => ui.panel({ id: 'summary', container: 'host:dashboard', scope,
    label: 'Summary', component: Widget, permissions: [permission], defaultSize: { w: 4, h: 2 }, hasHeading: true }))
  await assert.rejects(registry.mount(declaration, definition, { permissions: [permission] }), /scope was not granted/)
  await assert.rejects(registry.mount(declaration, definition, { scopes: [scope] }), /permission was not granted/)
  const stop = await registry.mount(declaration, definition, { scopes: [scope], permissions: [permission] })
  assert.deepEqual(registry.panels('host:dashboard', () => false), [])
  assert.equal(registry.panels('host:dashboard', yes)[0].id, 'reports:summary')
  assert.deepEqual(registry.panels('host:dashboard', yes)[0].defaultSize, { w: 4, h: 2 })
  assert.equal(registry.panels('host:dashboard', yes)[0].hasHeading, true)
  await stop()
  assert.deepEqual(registry.panels('host:dashboard', yes), [])
  await assert.rejects(registry.mount(declaration, plugin(ui => ui.panel({ id: 'bad', container: 'host:dashboard', scope,
    label: 'Bad', component: Widget, permissions: [permission], defaultSize: { w: 1, h: 2 } })),
  { scopes: [scope], permissions: [permission] }), /Invalid dashboard panel size/)
})

test('file action panels require a granted panel-only scope, permission and icon, and detach on stop', async t => {
  const localeStore = createLocaleStore()
  const scope = 'files.actions'
  const permissions = ['storage:access']
  const registry = await registryFor(t, {
    localeStore,
    hostScopes: [{ id: scope, path: '/files/actions', panelsOnly: true }],
    authorizeHostScope: (_scope, id) => id === 'guest',
    hostContainers: ['file-actions', 'path-actions'].map(id => ({ id, scope, presentation: 'menu', permissions })),
  })
  const guest = manifest('guest', { routeScopes: [scope], permissions })
  const grants = { scopes: [scope], permissions }
  const action = { id: 'action', container: 'host:file-actions', scope, label: { key: 'act', fallback: '操作' }, component: Page }
  await assert.rejects(registry.mount(guest, plugin(ui => ui.panel({ ...action, icon: Widget })), { permissions }), /scope was not granted/)
  await assert.rejects(registry.mount(guest, plugin(ui => ui.panel({ ...action, icon: Widget })), { scopes: [scope] }), /permission was not granted/)
  await assert.rejects(registry.mount(guest, plugin(ui => ui.panel(action)), grants), /React component/)
  await assert.rejects(registry.mount(guest, plugin(ui => ui.panel({ ...action, icon: 'lock' })), grants), /React component/)
  await assert.rejects(registry.mount(guest, plugin(ui => ui.route({ id: 'route', scope, path: 'test', component: Page })), grants), /only grants panels/)
  const stop = await registry.mount(guest, {
    inject: ['platformBrowser'], messages: { 'zh-CN': { act: '操作' }, en: { act: 'Action' } },
    apply({ platformBrowser }) {
      platformBrowser.panel({ ...action, icon: Widget })
      platformBrowser.panel({ ...action, id: 'path', icon: Widget, container: 'host:path-actions' })
    },
  }, grants)
  assert.deepEqual(registry.panels(action.container), [])
  assert.deepEqual(registry.panels(action.container, () => false), [])
  assert.equal(registry.panels(action.container, yes)[0].icon, Widget)
  localeStore.setLocale('en')
  assert.equal(registry.panels('host:path-actions', yes)[0].label, 'Action')
  const revision = registry.getSnapshot().revision
  await stop()
  assert.ok(registry.getSnapshot().revision > revision)
  assert.deepEqual(registry.panels(action.container, yes), [])
  assert.deepEqual(registry.panels('host:path-actions', yes), [])
})

test('requires both component provider approval and granted permission, and reports unavailable dependencies', async t => {
  const registry = await registryFor(t)
  const permissions = ['widget:view']
  const stop = await registry.mount(manifest('provider', { permissions }), plugin(ui => {
    ui.component({ id: 'widget', version: '1.0.0', component: Widget, permissions, allow: ['consumer', 'limited'] })
  }), { permissions })
  let lookup
  const changes = []
  const stopConsumer = await registry.mount(manifest('consumer', { permissions }), plugin(ui => {
    lookup = ui.resolveComponent.bind(ui)
    ui.subscribe(() => { changes.push(lookup('provider:widget', '1.0.0', yes).status) })
  }), { permissions })
  assert.deepEqual(lookup('provider:widget', '1.0.0'), { status: 'unavailable', reason: 'forbidden' })
  assert.deepEqual(lookup('provider:widget', '2.0.0', yes), { status: 'unavailable', reason: 'version' })
  assert.equal(lookup('provider:widget', '1.0.0', yes).component, Widget)
  await registry.mount(manifest('stranger', { permissions }), plugin(ui => {
    assert.deepEqual(ui.resolveComponent('provider:widget', '1.0.0', yes), {
      status: 'unavailable', reason: 'forbidden',
    })
  }), { permissions })
  await registry.mount(manifest('limited', { permissions }), plugin(ui => {
    assert.deepEqual(ui.resolveComponent('provider:widget', '1.0.0', yes), {
      status: 'unavailable', reason: 'forbidden',
    })
  }))
  await stop()
  assert.deepEqual(lookup('provider:widget', '1.0.0', yes), { status: 'unavailable', reason: 'missing' })
  assert.equal(changes.at(-1), 'unavailable')
  await stopConsumer()
  const stoppedChanges = changes.length
  await registry.mount(manifest('provider', { permissions }), plugin(ui => {
    ui.component({ id: 'widget', version: '1.0.0', component: Widget, permissions, allow: ['consumer'] })
  }), { permissions })
  assert.equal(changes.length, stoppedChanges)
})

test('child fibers own their own registrations and disposing the registry preserves a supplied root context', async t => {
  const context = new Context()
  const untouched = context.use(() => {})
  await untouched
  t.after(() => context.fiber.dispose())
  const registry = await registryFor(t, { context })
  let child
  await registry.mount(manifest('container'), plugin(async (ui, ctx) => {
    ui.container({ id: 'workspace', path: '', component: Container })
    child = ctx.use(plugin(childUi => {
      childUi.route({ id: 'child', path: 'child', component: Page })
      childUi.menu({ id: 'child', route: 'child', label: 'Child' })
    }))
    await child
  }))
  const root = '/app/plugins/container'
  const path = `${root}/child`
  assert.equal(registry.resolve(path).status, 'ready')
  await child.dispose()
  assert.equal(registry.resolve(path).status, 'not-found')
  assert.equal(registry.resolve(root).status, 'ready')
  assert.deepEqual(registry.navigation(), [])
  await registry.dispose()
  assert.equal(untouched.state, FiberState.ACTIVE)
  await assert.rejects(registry.mount(manifest('later'), plugin(() => {})), /registry is closed/)
})

test('resolves registered labels per plugin and clears scoped subscribers after unmount and failed activation', async t => {
  const localeStore = createLocaleStore({ locale: 'zh-CN' })
  const registry = await registryFor(t, { localeStore })
  const notification = []
  const stopObserving = registry.subscribe(() => {
    notification.push(registry.navigation().map(entry => entry.label))
  })
  t.after(stopObserving)

  let firstScope
  const first = defineBrowserPlugin({
    inject: ['platformBrowser', 'platformI18n'],
    messages: { 'zh-CN': { title: '第一' }, en: { title: 'First' } },
    apply(ctx) {
      firstScope = ctx.platformI18n.scope()
      ctx.platformBrowser.route({ id: 'home', path: '', component: Page })
      ctx.platformBrowser.menu({ id: 'home', route: 'home', label: { key: 'title', fallback: 'Fallback' } })
    },
  })
  const stopFirst = await registry.mount(manifest('first'), first)
  await registry.mount(manifest('second'), defineBrowserPlugin({
    inject: ['platformBrowser'],
    messages: { 'zh-CN': { title: '第二' } },
    apply(ctx) {
      ctx.platformBrowser.container({ id: 'home', path: '', component: Container })
      ctx.platformBrowser.menu({ id: 'home', route: 'home', label: { key: 'title', fallback: 'Fallback' } })
      ctx.platformBrowser.panel({
        id: 'panel', container: 'second:home', label: { key: 'missing', fallback: 'Panel' }, component: Page,
      })
    },
  }))
  assert.deepEqual(registry.navigation().map(entry => entry.label), ['第一', '第二'])
  let calls = 0
  firstScope.subscribe(() => { calls++ })
  localeStore.setLocale('en')
  assert.deepEqual(notification.at(-1), ['First', '第二'])
  assert.equal(registry.panels('second:home')[0].label, 'Panel')
  assert.equal(calls, 1)
  await stopFirst()
  assert.equal(localeStore.getScope('plugin:first'), undefined)
  localeStore.setLocale('zh-CN')
  assert.equal(calls, 1)
  assert.deepEqual(registry.navigation().map(entry => entry.label), ['第二'])
  assert.equal(firstScope.t('title'), 'title')

  await assert.rejects(registry.mount(manifest('failure'), defineBrowserPlugin({
    inject: ['platformI18n'],
    messages: { 'zh-CN': { title: '失败' } },
    apply(ctx) {
      assert.equal(ctx.platformI18n.scope().t('title'), '失败')
      throw new Error('Failed apply')
    },
  })), /Failed apply/)
  assert.equal(localeStore.getScope('plugin:failure'), undefined)
  await registry.dispose()
  assert.equal(localeStore.getScope('plugin:second'), undefined)
})
