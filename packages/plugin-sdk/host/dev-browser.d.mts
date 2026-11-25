import type { createBrowserPluginLoader } from './browser-loader.mjs'
import type { InstalledBrowserPlugin } from './local-catalog.mjs'

export interface BrowserPluginHmrSnapshot {
  readonly plugins: readonly InstalledBrowserPlugin[]
  readonly candidates?: readonly { readonly id: string; readonly revision: string }[]
}

export interface BrowserPluginHmrResult {
  readonly id: string
  readonly revision: string
  readonly status: 'accepted' | 'rejected'
}

export interface BrowserPluginHmrOptions {
  loader: Pick<ReturnType<typeof createBrowserPluginLoader>, 'mount' | 'unmount'>
  initial?: readonly InstalledBrowserPlugin[]
  hostScopes?: readonly string[]
  configFor?(plugin: InstalledBrowserPlugin): unknown
  onError?(error: unknown): void
}

export declare function createBrowserPluginHmr(options: BrowserPluginHmrOptions & {
  report?(result: BrowserPluginHmrResult): void | Promise<void>
}): {
  reconcile(snapshot: BrowserPluginHmrSnapshot): Promise<void>
  dispose(): Promise<void>
}

export declare function connectBrowserPluginHmr(options: BrowserPluginHmrOptions & {
  enabled: boolean
  token?: string
  retryMs?: number
  fetcher?: typeof fetch
}): { dispose(): Promise<void> }
