import type { IncomingMessage, ServerResponse } from 'node:http'
import type { PluginManifest } from '../sdk/manifest.mjs'
import type { ServerDisposer } from '../server/definition.mjs'

export interface InstalledPluginGrants {
  readonly permissions: readonly string[]
  readonly scopes: readonly string[]
}

export interface InstalledBrowserPlugin {
  readonly manifest: PluginManifest
  readonly revision: string
  readonly grants: InstalledPluginGrants
}

export interface LocalPluginInstallOptions {
  trusted: true
  permissions?: readonly string[]
  scopes?: readonly string[]
  config?: unknown
}

export interface PreparedLocalPlugin {
  readonly manifest: PluginManifest
  readonly revision: string
  readonly client?: InstalledBrowserPlugin
}

export interface LocalPluginCatalog {
  prepare(root: string, options: LocalPluginInstallOptions): Promise<PreparedLocalPlugin>
  activate(packageSnapshot: PreparedLocalPlugin): Promise<PluginManifest>
  retain(packageSnapshot: PreparedLocalPlugin): () => void
  install(root: string, options: LocalPluginInstallOptions): Promise<PluginManifest>
  uninstall(id: string): Promise<boolean>
  handle(request: IncomingMessage, response: ServerResponse, pathname: string): Promise<boolean>
  list(): readonly InstalledBrowserPlugin[]
  listActiveManifests(): readonly PluginManifest[]
  listDocumentation(): readonly {
    readonly id: string; readonly version: string; readonly title: string
    readonly pages: readonly { readonly path: string; readonly title: string; readonly audience?: 'human' | 'agent'; readonly content: string }[]
  }[]
  dispose(): Promise<void>
}

export declare function createLocalPluginCatalog(options?: {
  mountBackend?(plugin: {
    manifest: PluginManifest
    modulePath: string
    grants: InstalledPluginGrants
    config: unknown
  }): Promise<ServerDisposer>
  temporaryDirectory?: string
  maxPackageBytes?: number
}): LocalPluginCatalog
