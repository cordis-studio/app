import type { Component, Context } from 'cordis'
import type { PluginManifestInput } from '../sdk/manifest.mjs'
import type { PluginState, ServerDisposer, ServerPluginDefinition } from './definition.mjs'

export * from './definition.mjs'

/** @internal Host-side audit binding for an approved SDK provider route. */
export function isCredentialProviderRoute(handler: unknown, id: string, type?: string): boolean

export interface ServerPluginHost {
  readonly context: Pick<Context, 'get'>
  readonly pluginState?: { forPlugin(id: string): PluginState }
  readonly inbox?: { forPlugin(id: string): { send(input: { userId: string; title: string; body: string;
    priority?: 'info' | 'warning' | 'critical'; deliverAt?: number }): { id: string; deliverAt: number } } }
  readonly respond?: (status: number, body: unknown, headers?: Record<string, string>) => unknown
  mountPlugin(id: string, plugin: Component.Object, config?: unknown): Promise<ServerDisposer>
}

export interface ServerMountOptions {
  config?: unknown
  grants?: readonly string[] | ReadonlySet<string>
  credentials?: 1
}

export function mountServerPlugin<Config>(
  host: ServerPluginHost,
  manifest: PluginManifestInput,
  definition: ServerPluginDefinition<Config>,
  options?: ServerMountOptions,
): Promise<ServerDisposer>
