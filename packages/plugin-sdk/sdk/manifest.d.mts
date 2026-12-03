export const SDK_VERSION: '1.0.0'
export const PLUGIN_MANIFEST_FILENAME: 'cordiss.plugin.json'

type ConfigScalar = string | number | boolean
type ConfigScalarType = 'string' | 'integer' | 'number' | 'boolean'
type ConfigField = { readonly title?: string; readonly description?: string } & (
  { readonly type: ConfigScalarType; readonly enum?: readonly ConfigScalar[]; readonly default?: ConfigScalar;
    readonly minimum?: number; readonly maximum?: number; readonly minLength?: number; readonly maxLength?: number } |
  { readonly type: 'array'; readonly items: { readonly type: ConfigScalarType; readonly enum: readonly ConfigScalar[] };
    readonly default?: readonly ConfigScalar[]; readonly uniqueItems?: boolean; readonly minItems?: number; readonly maxItems?: number }
)
export interface PluginConfigSchema {
  readonly $schema?: 'https://json-schema.org/draft/2020-12/schema'
  readonly type: 'object'
  readonly title?: string
  readonly description?: string
  readonly additionalProperties: false
  readonly properties: Readonly<Record<string, ConfigField>>
  readonly required?: readonly string[]
}

export interface PluginDocumentation {
  readonly title: string
  readonly pages: readonly { readonly path: string; readonly title: string; readonly audience?: 'human' | 'agent' }[]
}

export interface PluginManifestInput {
  readonly id: string
  readonly version: string
  readonly sdkVersion: typeof SDK_VERSION
  readonly entries: {
    readonly backend?: string
    readonly browser?: string
    readonly styles?: readonly string[]
    readonly assets?: readonly string[]
  }
  readonly permissions?: readonly string[]
  readonly routeScopes?: readonly string[]
  readonly requires?: Readonly<Record<string, string>>
  readonly provides?: Readonly<Record<string, string>>
  readonly configSchema?: PluginConfigSchema
  readonly documentation?: PluginDocumentation
}

export interface PluginManifest extends PluginManifestInput {
  readonly entries: PluginManifestInput['entries'] & {
    readonly styles: readonly string[]
    readonly assets: readonly string[]
  }
  readonly permissions: readonly string[]
  readonly routeScopes: readonly string[]
  readonly requires: Readonly<Record<string, string>>
  readonly provides: Readonly<Record<string, string>>
}

export function validateManifest(input: unknown): PluginManifest
export function validateDocumentation(input: unknown): PluginDocumentation
export function declaredPackageFiles(manifest: Pick<PluginManifest, 'entries' | 'documentation'>): string[]
export function assertServiceRequirements(manifest: PluginManifest, availableServices?: Readonly<Record<string, string>>): void
