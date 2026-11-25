import type { BrowserRegistry } from '../browser/registry.mjs'
import type { InstalledBrowserPlugin } from './local-catalog.mjs'

export declare function fetchLocalPlugins(fetcher?: typeof fetch, options?: { signal?: AbortSignal }): Promise<readonly InstalledBrowserPlugin[]>
export declare function createBrowserPluginLoader(options: { registry: BrowserRegistry; document?: Document }): {
  mount(plugin: InstalledBrowserPlugin, config?: unknown): Promise<void>
  unmount(id: string): Promise<boolean>
  dispose(): Promise<void>
}
