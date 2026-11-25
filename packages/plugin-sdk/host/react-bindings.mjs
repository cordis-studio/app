import { createElement, Fragment, useSyncExternalStore } from 'react'
export { VerifiedActionContext } from '../browser/verification-context.mjs'

function useRegistry(registry) {
  useSyncExternalStore(registry.subscribe, registry.getSnapshot, registry.getSnapshot)
}

export function usePluginNavigation(registry, mayAccess) {
  useRegistry(registry)
  return registry.navigation(mayAccess)
}

export function usePluginComponent(registry, id, version, mayAccess) {
  useRegistry(registry)
  return registry.component(id, version, mayAccess)
}

export function PluginRouteOutlet({ registry, path, mayAccess, fallback }) {
  useRegistry(registry)
  const match = registry.resolve(path, mayAccess)
  if (match.status !== 'ready') return fallback?.(match.status) ?? null
  const node = createElement(match.route.component, { key: match.route.id })
  return match.containers.reduceRight((child, container) =>
    createElement(container.component, { key: container.id }, child), node)
}

export function PluginPanels({ registry, container, mayAccess, renderPanel }) {
  useRegistry(registry)
  return createElement(Fragment, null, registry.panels(container, mayAccess).map(panel => {
    const node = createElement(panel.component)
    return createElement(Fragment, { key: panel.id }, renderPanel ? renderPanel(panel, node) : node)
  }))
}
