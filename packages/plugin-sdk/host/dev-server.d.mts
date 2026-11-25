import type { IncomingMessage, ServerResponse } from 'node:http'
import type { LocalPluginCatalog } from './local-catalog.mjs'

type InstallOptions = Parameters<LocalPluginCatalog['install']>[1]

export interface DevPluginWatch {
  readonly id: string
  reload(): Promise<boolean>
  stop(): Promise<void>
}

export interface DevPluginCoordinator {
  watch(root: string, options: InstallOptions): Promise<DevPluginWatch>
  handle(request: IncomingMessage, response: ServerResponse, pathname: string): Promise<boolean>
  dispose(): Promise<void>
}

export declare function createDevPluginCoordinator(options?:
  | { enabled?: false }
  | {
    enabled: true
    catalog: LocalPluginCatalog
    token: string
    debounceMs?: number
    retryMs?: number
    watchIntervalMs?: number
    acknowledgementMs?: number
    onError?(error: unknown, pluginId?: string): void
  }
): DevPluginCoordinator
