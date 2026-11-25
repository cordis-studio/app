import { Context, FiberState, Service } from 'cordis'
import { validateManifest } from '../sdk/manifest.mjs'
import { createLocaleStore, localizeLabel, normalizeLabel } from '../shared/i18n.mjs'
import { createBrowserI18n } from './i18n.mjs'
import { createVerifiedActionReference } from './verification.mjs'

const segment = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const scopeIdPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\.[a-z0-9]+(?:-[a-z0-9]+)*)*$/
const componentIdPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*:[a-z0-9]+(?:-[a-z0-9]+)*$/
const permissionPattern = /^[a-z0-9]+(?:[.:-][a-z0-9]+)*$/
const versionPattern = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/
const reactComponentTypes = new Set([
  Symbol.for('react.forward_ref'), Symbol.for('react.memo'), Symbol.for('react.lazy'),
])
const namespace = '/app/plugins'
const empty = Object.freeze([])

function requireMatch(value, pattern, message) {
  if (typeof value !== 'string' || !pattern.test(value)) throw new TypeError(message)
  return value
}

function checkedList(values = [], pattern, label) {
  if (!Array.isArray(values)) throw new TypeError(`Invalid ${label} list`)
  return [...new Set(Array.from(values, value => requireMatch(value, pattern, `Invalid ${label}: ${value}`)))]
}

function canonicalPath(value) {
  if (typeof value !== 'string' || value.length > 1024 || value.includes('//')) {
    throw new TypeError('Invalid browser path')
  }
  const path = value !== '/' && value.endsWith('/') ? value.slice(0, -1) : value
  const relative = path.startsWith('/') ? path.slice(1) : path
  if (relative && !relative.split('/').every(part => segment.test(part))) {
    throw new TypeError(`Invalid browser path: ${value}`)
  }
  return path
}

function absolutePath(value) {
  const path = canonicalPath(value)
  if (!path.startsWith('/')) throw new TypeError(`Expected an absolute browser path: ${value}`)
  return path
}

function within(path, base) {
  return path === base || base === '/' || path.startsWith(`${base}/`)
}

function overlaps(first, second) {
  return within(first, second) || within(second, first)
}

function pathInScope(value, scope) {
  const relative = canonicalPath(value)
  const path = relative.startsWith('/') ? relative : relative ? `${scope.href}/${relative}` : scope.href
  if (!within(path, scope.href)) throw new Error(`Browser path escapes scope ${scope.id}: ${path}`)
  return path
}

function scopeLineage(scope) {
  const ancestors = []
  for (let current = scope; current; current = current.parent) ancestors.push(current)
  return ancestors
}

function checkedComponent(component) {
  if (typeof component !== 'function' && !reactComponentTypes.has(component?.$$typeof)) {
    throw new TypeError('Expected a React component')
  }
  return component
}

function effectivePermissions(permissions, dependencies) {
  return Object.freeze([...new Set([...permissions, ...dependencies.flatMap(entry => entry.permissions)])])
}

function allowed(entry, mayAccess) {
  try {
    return entry.permissions.every(permission => mayAccess?.(permission) === true)
  } catch {
    return false
  }
}

export async function createBrowserRegistry({
  context = new Context(),
  localeStore = createLocaleStore(),
  hostScopes = [],
  authorizeHostScope,
  hostContainers = [],
  reservedPaths = [],
  onError = error => console.error(error),
} = {}) {
  const pluginScope = Symbol('browserPlugin')
  const i18n = createBrowserI18n(pluginScope, localeStore)
  const scopes = new Map()
  const containers = new Map()
  const paths = new Map()
  const routes = new Map()
  const menus = new Map()
  const panels = new Map()
  const components = new Map()
  const mounted = new Map()
  const subscribers = new Set()
  const reserved = new Set(reservedPaths.map(absolutePath))
  let snapshot = Object.freeze({ revision: 0 })
  let closing

  function publish() {
    snapshot = Object.freeze({ revision: snapshot.revision + 1 })
    for (const subscriber of [...subscribers]) {
      try {
        subscriber()
      } catch (error) {
        try {
          onError(error)
        } catch {
          // Listener failures must not interrupt registration or disposal.
        }
      }
    }
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') throw new TypeError('Expected a browser registry listener')
    const notify = () => listener()
    subscribers.add(notify)
    return () => { subscribers.delete(notify) }
  }

  function activePluginFiber(record, fiber, allowStaged) {
    if (!record || record.stopping || mounted.get(record.id) !== record || (!record.committed && !allowStaged)) {
      return false
    }
    const rootUid = record.fiber?.uid
    if (rootUid == null || !fiber) return false
    // Cordis can return different traced objects for the same fiber.
    for (let current = fiber; ; current = current.parent.fiber) {
      if (current.uid == null || current.uid === 0) return false
      if (current.state !== FiberState.ACTIVE && !(allowStaged && current.state === FiberState.LOADING)) return false
      if (current.uid === rootUid) return true
    }
  }

  function isAvailable(entry, requester, visited = new Set()) {
    if (!entry || entry.detached) return false
    if (visited.has(entry)) return true
    visited.add(entry)
    if (entry.record) {
      const { record, fiber = record.fiber } = entry
      if (!activePluginFiber(record, fiber, requester === record)) return false
    }
    return entry.dependencies.every(dependency => isAvailable(dependency, requester, visited))
  }

  function register(indexes, entry, permissions, dependencies, record, ctx) {
    const parents = [...new Set(dependencies)]
    const { id } = entry
    for (const [index, key] of indexes) {
      if (index.has(key)) throw new Error(`Browser contribution already registered: ${key}`)
    }
    const children = new Set()
    Object.assign(entry, {
      dependencies: parents,
      children,
      permissions: effectivePermissions(permissions, parents),
      record,
      fiber: ctx?.fiber,
      detached: false,
      detach() {
        if (entry.detached) return
        entry.detached = true
        for (const child of children) child.detach()
        for (const [index, key] of indexes) index.delete(key)
        for (const parent of parents) parent.children.delete(entry)
        if (record) publish()
      },
    })
    function insert() {
      for (const [index, key] of indexes) index.set(key, entry)
      for (const parent of parents) parent.children.add(entry)
      if (ctx) publish()
      return entry.detach
    }
    const stop = ctx ? ctx.effect(insert, `browser contribution: ${id}`) : insert()
    return async () => { await stop() }
  }

  function actor(ctx) {
    const record = ctx[pluginScope]
    if (!activePluginFiber(record, ctx.fiber, true)) {
      throw new Error('Browser contributions require an active plugin context')
    }
    return record
  }

  function claimedPermissions(record, permissions) {
    const claims = checkedList(permissions, permissionPattern, 'permission')
    for (const permission of claims) {
      if (!record.permissions.has(permission)) throw new Error(`Browser permission was not granted: ${permission}`)
    }
    return claims
  }

  function selectScope(record, id = record.id) {
    const scope = scopes.get(requireMatch(id, scopeIdPattern, 'Invalid browser scope ID'))
    if (!isAvailable(scope, record)) throw new Error(`Browser scope is unavailable: ${id}`)
    const admittedByHost = scope.pluginId === undefined && authorizeHostScope?.(id, record.id) === true
    if (scope.pluginId !== record.id && !((scope.allow.includes(record.id) || admittedByHost) && record.scopes.has(id))) {
      throw new Error(`Browser scope was not granted: ${id}`)
    }
    return scope
  }

  function checkScopePath(href, lineage) {
    for (const scope of scopes.values()) {
      if (!lineage.includes(scope) && overlaps(href, scope.href)) {
        throw new Error(`Browser path conflicts with scope ${scope.id}: ${href}`)
      }
    }
  }

  function parentRoute(href, authorization, record) {
    let parent
    const allowedContainers = new Set()
    for (const scope of authorization) {
      for (let container = scope.container; container; container = container.parent) allowedContainers.add(container)
    }
    for (const entry of paths.values()) {
      if (href === entry.href) continue
      if (within(entry.href, href)) throw new Error(`Browser path is an ancestor of an existing route: ${href}`)
      if (!within(href, entry.href)) continue
      if (entry.kind !== 'container' || !isAvailable(entry, record)) {
        throw new Error(`Browser path cannot nest under ${entry.href}`)
      }
      if (entry.pluginId !== record.id && !allowedContainers.has(entry)) {
        throw new Error(`Browser container was not delegated: ${entry.href}`)
      }
      if (!parent || parent.href.length < entry.href.length) parent = entry
    }
    return parent
  }

  function registerPage(ctx, kind, definition) {
    const record = actor(ctx)
    const localId = requireMatch(definition.id, segment, 'Invalid browser route ID')
    const id = `${record.id}:${localId}`
    const scope = selectScope(record, definition.scope)
    if (scope.panelsOnly) throw new Error(`Browser scope only grants panels: ${scope.id}`)
    const lineage = scopeLineage(scope)
    const href = pathInScope(definition.path, scope)
    if (scope.pluginId !== record.id && href === scope.href) {
      throw new Error(`Delegated route requires a narrower browser path: ${href}`)
    }
    if (reserved.has(href) || paths.has(href)) throw new Error(`Browser path already registered: ${href}`)
    checkScopePath(href, lineage)
    const parent = parentRoute(href, lineage, record)
    const { title, icon } = definition
    const entry = {
      id, pluginId: record.id, href, kind, parent, component: checkedComponent(definition.component),
      title: title === undefined ? undefined : normalizeLabel(title),
      icon: icon === undefined ? undefined : checkedComponent(icon),
    }
    const indexes = [[routes, id], [paths, href]]
    if (kind === 'container') indexes.push([containers, id])
    return register(indexes, entry, claimedPermissions(record, definition.permissions),
      parent ? [scope, parent] : [scope], record, ctx)
  }

  function addHostScope(definition) {
    const id = requireMatch(definition.id, scopeIdPattern, 'Invalid host browser scope ID')
    const href = absolutePath(definition.path)
    if (overlaps(href, namespace)) throw new Error(`Host browser scope overlaps plugin roots: ${href}`)
    const parent = definition.parent === undefined ? undefined : scopes.get(definition.parent)
    if (definition.parent !== undefined && (!parent || parent.href === href || !within(href, parent.href))) {
      throw new Error(`Invalid host browser parent scope: ${definition.parent}`)
    }
    checkScopePath(href, scopeLineage(parent))
    const allow = checkedList(definition.allow, segment, 'plugin ID')
    const delegate = checkedList(definition.delegate, segment, 'delegated plugin ID')
    if (delegate.some(plugin => !allow.includes(plugin))) throw new Error(`Browser scope delegation must be allowed: ${id}`)
    const permissions = checkedList(definition.permissions, permissionPattern, 'permission')
    register([[scopes, id]], { id, href, parent, allow, delegate, panelsOnly: definition.panelsOnly === true }, permissions, parent ? [parent] : [])
  }

  for (const definition of hostScopes) addHostScope(definition)
  for (const definition of hostContainers) {
    const id = `host:${requireMatch(definition.id, segment, 'Invalid host container ID')}`
    const grantScope = scopes.get(definition.scope)
    if (!grantScope) throw new Error(`Unknown host container scope: ${definition.scope}`)
    register([[containers, id]], { id, grantScope, menu: definition.presentation === 'menu' },
      checkedList(definition.permissions, permissionPattern, 'permission'), [grantScope])
  }

  function componentResult(id, version, mayAccess, requester) {
    requireMatch(id, componentIdPattern, 'Invalid browser component reference')
    requireMatch(version, versionPattern, 'Expected an exact browser component version')
    const entry = components.get(id)
    if (!isAvailable(entry, requester)) return { status: 'unavailable', reason: 'missing' }
    if (entry.version !== version) return { status: 'unavailable', reason: 'version' }
    if ((requester && requester.id !== entry.pluginId &&
        !(entry.allow.includes(requester.id) && entry.permissions.every(permission => requester.permissions.has(permission)))) ||
        !allowed(entry, mayAccess)) {
      return { status: 'unavailable', reason: 'forbidden' }
    }
    return { status: 'ready', id, version, component: entry.component }
  }

  class PlatformBrowser extends Service {
    constructor(ctx) {
      super(ctx, 'platformBrowser')
      ctx.effect(() => localeStore.subscribe(publish), 'browser locale subscription')
      ctx.on('internal/status', fiber => {
        if (fiber.ctx[pluginScope]) publish()
      }, { global: true })
    }

    route(definition) {
      return registerPage(this.ctx, 'route', definition)
    }

    verifiedAction(name) {
      const ctx = this.ctx
      const record = actor(ctx)
      if (!record.permissions.has('identity:verify')) throw new Error('Browser verification requires the identity:verify host grant')
      const action = requireMatch(name, segment, 'Invalid browser action name')
      return createVerifiedActionReference(`${record.id}.${action}`, () => activePluginFiber(record, ctx.fiber, false))
    }

    container(definition) {
      return registerPage(this.ctx, 'container', definition)
    }

    scope(definition) {
      const ctx = this.ctx
      const record = actor(ctx)
      const id = requireMatch(definition.id, scopeIdPattern, 'Invalid browser scope ID')
      if (!id.startsWith(`${record.id}.`)) throw new Error(`Browser scope ID must use its plugin prefix: ${id}`)
      const parent = selectScope(record, definition.parent)
      if (parent.panelsOnly) throw new Error(`Browser scope only grants panels: ${parent.id}`)
      if (parent.pluginId !== record.id && !parent.delegate.includes(record.id)) {
        throw new Error(`Browser scope cannot be delegated by ${record.id}: ${parent.id}`)
      }
      const lineage = scopeLineage(parent)
      const href = pathInScope(definition.path, parent)
      if (href === parent.href) throw new Error(`Browser scope must have a narrower path: ${id}`)
      checkScopePath(href, lineage)
      const parentEntry = parentRoute(href, lineage, record)
      const current = paths.get(href)
      const container = definition.container === undefined ? undefined : containers.get(
        `${record.id}:${requireMatch(definition.container, segment, 'Invalid browser container ID')}`)
      if ((definition.container !== undefined && (!isAvailable(container, record) || !within(href, container.href))) ||
          (current && current !== container) ||
          (!current && parentEntry?.pluginId === record.id && parentEntry !== container)) {
        throw new Error(`Browser scope needs its owning container: ${href}`)
      }
      const dependencies = [parent, container, parentEntry].filter(Boolean)
      const allow = checkedList(definition.allow, segment, 'plugin ID')
      const delegate = checkedList(definition.delegate, segment, 'delegated plugin ID')
      if (delegate.some(plugin => !allow.includes(plugin))) throw new Error(`Browser scope delegation must be allowed: ${id}`)
      const permissions = claimedPermissions(record, definition.permissions)
      return register([[scopes, id]], { id, pluginId: record.id, href, parent, container, allow, delegate },
        permissions, dependencies, record, ctx)
    }

    menu(definition) {
      const ctx = this.ctx
      const record = actor(ctx)
      const id = `${record.id}:${requireMatch(definition.id, segment, 'Invalid browser menu ID')}`
      const route = routes.get(`${record.id}:${requireMatch(definition.route, segment, 'Invalid browser route ID')}`)
      if (!isAvailable(route, record)) throw new Error(`Browser menu route is unavailable: ${definition.route}`)
      let parent
      if (definition.parent !== undefined) {
        const parentId = requireMatch(definition.parent, segment, 'Invalid browser parent menu ID')
        parent = menus.get(`${record.id}:${parentId}`)
        if (!isAvailable(parent, record) || parent.parent) {
          throw new Error(`Browser primary menu is unavailable: ${parentId}`)
        }
        if (parent.route === route) throw new Error('Browser child menu must target a different route from its parent')
      }
      if ([...menus.values()].some(menu => menu.route === route && (parent || menu.parent))) {
        throw new Error(`Browser child menu requires a unique navigation route: ${route.href}`)
      }
      if (definition.group !== undefined && !parent) throw new Error('Browser menu groups require a parent menu')
      if (definition.isDefault !== undefined && (typeof definition.isDefault !== 'boolean' || !parent)) {
        throw new Error('Browser default menu requires a parent menu')
      }
      if (definition.isDefault && [...menus.values()].some(menu => menu.parent === parent && menu.isDefault)) {
        throw new Error('Browser parent menu already has a default child')
      }
      const label = normalizeLabel(definition.label)
      const group = definition.group === undefined ? undefined : normalizeLabel(definition.group)
      const icon = definition.icon === undefined ? undefined : checkedComponent(definition.icon)
      const dependencies = parent ? [route, parent] : [route]
      return register([[menus, id]], { id, route, label, icon, parent, group, isDefault: definition.isDefault === true }, [], dependencies, record, ctx)
    }

    panel(definition) {
      const ctx = this.ctx
      const record = actor(ctx)
      const id = `${record.id}:${requireMatch(definition.id, segment, 'Invalid browser panel ID')}`
      const target = requireMatch(definition.container, componentIdPattern, 'Invalid browser container reference')
      const container = containers.get(target)
      if (!isAvailable(container, record)) throw new Error(`Browser panel container is unavailable: ${target}`)
      const dependencies = [container]
      if (definition.scope !== undefined || container.pluginId !== record.id) {
        if (definition.scope === undefined) throw new Error(`Browser panel requires an explicit scope: ${target}`)
        const scope = selectScope(record, definition.scope)
        if (scope.container !== container && scope !== container.grantScope) {
          throw new Error(`Browser scope does not grant this panel container: ${target}`)
        }
        dependencies.push(scope)
      }
      const entry = {
        id, container, label: normalizeLabel(definition.label), component: checkedComponent(definition.component),
        icon: definition.icon === undefined && !container.menu ? undefined : checkedComponent(definition.icon),
      }
      if (definition.menuGroup !== undefined) {
        if (!['host:file-actions', 'host:path-actions'].includes(target) || definition.menuGroup !== 'move') throw new Error('Invalid file action group')
        entry.menuGroup = definition.menuGroup
      }
      if (definition.defaultSize !== undefined) {
        const size = definition.defaultSize
        if (target !== 'host:dashboard' || !size || typeof size !== 'object' || Array.isArray(size) ||
            Object.keys(size).some(key => !['w', 'h'].includes(key)) ||
            !Number.isInteger(size.w) || size.w < 2 || size.w > 12 || !Number.isInteger(size.h) || size.h < 2 || size.h > 12) {
          throw new Error('Invalid dashboard panel size')
        }
        entry.defaultSize = Object.freeze({ w: size.w, h: size.h })
      }
      if (definition.hasHeading !== undefined) {
        if (target !== 'host:dashboard' || typeof definition.hasHeading !== 'boolean') throw new Error('Invalid dashboard panel heading')
        entry.hasHeading = definition.hasHeading
      }
      if (container.menu) claimedPermissions(record, effectivePermissions([], dependencies))
      return register([[panels, id]], entry, claimedPermissions(record, definition.permissions), dependencies, record, ctx)
    }

    component(definition) {
      const ctx = this.ctx
      const record = actor(ctx)
      const id = `${record.id}:${requireMatch(definition.id, segment, 'Invalid browser component ID')}`
      const version = requireMatch(definition.version, versionPattern, 'Expected an exact browser component version')
      const allow = checkedList(definition.allow, segment, 'plugin ID')
      const entry = { id, pluginId: record.id, version, allow, component: checkedComponent(definition.component) }
      return register([[components, id]], entry, claimedPermissions(record, definition.permissions), [], record, ctx)
    }

    resolveComponent(id, version, mayAccess) {
      const ctx = this.ctx
      const record = ctx[pluginScope]
      return activePluginFiber(record, ctx.fiber, true)
        ? componentResult(id, version, mayAccess, record)
        : { status: 'unavailable', reason: 'missing' }
    }

    subscribe(listener) {
      const ctx = this.ctx
      if (!activePluginFiber(ctx[pluginScope], ctx.fiber, true)) return () => {}
      const stop = ctx.effect(() => subscribe(listener), 'browser registry subscription')
      return () => { void stop() }
    }

    getSnapshot() {
      return snapshot
    }

    onDispose(cleanup) {
      actor(this.ctx)
      if (typeof cleanup !== 'function') throw new TypeError('Expected a browser cleanup callback')
      const disposer = this.ctx.effect(() => cleanup, 'browser plugin cleanup')
      return async () => { await disposer() }
    }
  }

  const runtime = context.isolate('platformBrowser').isolate('platformI18n').use(async ctx => {
    const services = await Promise.all([ctx.use(PlatformBrowser), ctx.use(i18n.Component)])
    if (services.some(service => service.state !== FiberState.ACTIVE)) {
      throw new Error('Browser registry service did not activate')
    }
  })
  try {
    await runtime
    if (runtime.state !== FiberState.ACTIVE) throw new Error('Browser registry service did not activate')
  } catch (error) {
    await runtime.dispose()
    throw error
  }

  function stop(record) {
    if (record.stop) return record.stop
    record.stopping = true
    record.stop = Promise.resolve().then(async () => {
      try {
        await record.owner?.dispose()
      } finally {
        record.root.detach()
        mounted.delete(record.id)
      }
    })
    publish()
    return record.stop
  }

  function projectRoute(entry) {
    const { id, pluginId, href, component, permissions, title, icon, record } = entry
    return {
      id, pluginId, href, component, permissions,
      ...(title !== undefined && { title: localizeLabel(record.i18n, title) }),
      ...(icon !== undefined && { icon }),
    }
  }

  return {
    async mount(manifestInput, component, { permissions, scopes: scopeGrants } = {}, config) {
      if (closing || runtime.state !== FiberState.ACTIVE) throw new Error('Browser registry is closed')
      const manifest = validateManifest(manifestInput)
      const { id } = manifest
      if (!manifest.entries.browser) throw new Error(`Plugin has no browser entry: ${id}`)
      if (id === 'host') throw new Error('Browser plugin ID is reserved: host')
      if (mounted.has(id) || scopes.has(id)) throw new Error(`Browser plugin already mounted: ${id}`)
      const grants = checkedList(permissions, permissionPattern, 'permission grant')
      const externalScopes = checkedList(scopeGrants, scopeIdPattern, 'scope grant')
      if (grants.some(grant => !manifest.permissions.includes(grant)) ||
          externalScopes.some(grant => !manifest.routeScopes.includes(grant))) {
        throw new Error(`Browser grants must be declared by plugin ${id}`)
      }
      const root = { id, pluginId: id, href: `${namespace}/${id}`, allow: empty, delegate: empty }
      const record = { id, root, permissions: new Set(grants), scopes: new Set(externalScopes) }
      checkScopePath(root.href, [])
      register([[scopes, id]], root, [], [], record)
      mounted.set(id, record)
      try {
        record.owner = i18n.mount(runtime.ctx, record, component, config)
        await record.owner
        if (record.stopping || record.fiber.state !== FiberState.ACTIVE) {
          throw new Error(`Browser plugin did not activate: ${id}`)
        }
        record.committed = true
        publish()
      } catch (error) {
        await stop(record)
        throw error
      }
      return () => stop(record)
    },
    async unmount(id) {
      const record = mounted.get(id)
      if (record) await stop(record)
    },
    dispose() {
      if (!closing) {
        closing = Promise.resolve().then(async () => {
          try {
            await Promise.all([...mounted.values()].map(stop))
          } finally {
            await runtime.dispose()
            subscribers.clear()
          }
        })
      }
      return closing
    },
    subscribe,
    getSnapshot: () => snapshot,
    resolve(path, mayAccess) {
      let href
      try {
        href = absolutePath(path)
      } catch {
        return { status: 'not-found' }
      }
      const entry = paths.get(href)
      if (!isAvailable(entry)) return { status: 'not-found' }
      if (!allowed(entry, mayAccess)) return { status: 'forbidden' }
      const ancestors = []
      for (let parent = entry.parent; parent; parent = parent.parent) ancestors.unshift(projectRoute(parent))
      return { status: 'ready', route: projectRoute(entry), containers: ancestors }
    },
    navigation(mayAccess) {
      return [...menus.values()]
        .filter(entry => isAvailable(entry) && allowed(entry, mayAccess))
        .map(({ id, route, label, icon, parent, group, isDefault, record }) => ({
          id, href: route.href, label: localizeLabel(record.i18n, label), icon,
          ...(parent && { parentHref: parent.route.href }),
          ...(group && { group: localizeLabel(record.i18n, group) }),
          ...(isDefault && { isDefault: true }),
        }))
    },
    panels(container, mayAccess) {
      return [...panels.values()]
        .filter(entry => entry.container.id === container && isAvailable(entry) && allowed(entry, mayAccess))
        .map(({ id, label, icon, component, permissions, record, defaultSize, hasHeading, menuGroup }) => ({
          id, label: localizeLabel(record.i18n, label), component, permissions, ...(icon !== undefined && { icon }),
          ...(menuGroup !== undefined && { menuGroup }),
          ...(defaultSize !== undefined && { defaultSize }),
          ...(hasHeading !== undefined && { hasHeading }),
        }))
    },
    component(id, version, mayAccess) {
      return componentResult(id, version, mayAccess)
    },
  }
}
