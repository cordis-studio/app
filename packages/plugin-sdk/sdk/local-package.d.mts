import type { PluginManifest } from './manifest.mjs'

export interface LocalPluginPackage {
  readonly manifest: PluginManifest
  readonly root: string
  readonly files: {
    readonly backend?: string
    readonly browser?: string
    readonly styles: readonly string[]
    readonly assets: readonly string[]
    readonly documentation?: readonly string[]
  }
}

export function readLocalPlugin(packageRoot: string): Promise<LocalPluginPackage>
export function readPackageBytes(file: string, limit: number): Promise<Buffer>
