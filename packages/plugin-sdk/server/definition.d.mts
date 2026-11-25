import type { Component } from 'cordis'

export type ServerDisposer = () => void | Promise<void>
export type RouteAccess = { public: true; permission?: never; bearer?: true; apiKeyHeader?: true; googleApiKeyHeader?: true } |
  { public?: false; permission: string; bearer?: never; apiKeyHeader?: never; googleApiKeyHeader?: never }
export type RouteOptions = RouteAccess & (
  { method?: 'GET' | 'HEAD'; body?: never } |
  { method: 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS'; body?: 'json' }
) & { maxBodyBytes?: number; requireHttps?: boolean; allowLoopbackHttp?: true }

export interface RequestPrincipal {
  readonly id: string
  readonly kind: string
  readonly permissions?: readonly string[] | ReadonlySet<string>
  readonly credential?: { readonly kind: string }
}

export interface RouteRequestContext {
  readonly principal: RequestPrincipal | null
  readonly trustedOrigin: string | null
  readonly trustedTransport: 'https' | 'http' | 'loopback-development' | null
  readonly params: Readonly<Record<string, string | undefined>>
  readonly input: unknown
  readonly reauthorize: (() => Promise<boolean>) | undefined
  readonly signal: AbortSignal
  readonly auditCredential?: (type: PluginCredentialType, id: string, operation: string) => boolean
}

export interface PluginRequest extends AsyncIterable<Uint8Array> {
  readonly method: string | undefined
  readonly url: string
  readonly headers: Readonly<Record<string, string | undefined>>
  readonly headersDistinct: Readonly<{ origin?: readonly string[] }>
  readonly remoteAddress: string
  readonly signal: AbortSignal
  readonly bearerToken?: string | null
  readonly body: AsyncIterable<Uint8Array>
}

export type RouteHandler = (request: PluginRequest, context: RouteRequestContext) => unknown

export interface PluginState {
  read(): Record<string, unknown>
  revision?(): string
  readWithRevision?(): { state: Record<string, unknown>; revision: string }
  update<Result>(update: (draft: Record<string, unknown>) => Result): Result
}

export type DynamicPluginCredentialType = `${string}.${string}`
export type PluginCredentialType = 'model-api' | 'proxy-subscription' | 'proxy-connect' | DynamicPluginCredentialType

export interface PluginCredentialRef {
  readonly type: PluginCredentialType
  readonly id: string
}

export interface PluginCredential extends PluginCredentialRef {
  readonly issuer: string
  readonly subjectId: string | null
  readonly resourceId: string
  readonly name: string
  readonly permissions: readonly string[]
  readonly createdAt: number
  readonly expiresAt: number | null
  readonly disabled: boolean
  readonly revokedAt: number | null
  readonly generation: number
}

export interface CredentialSubject {
  readonly id: string
  readonly kind: 'user' | 'service'
  readonly permissions: readonly string[]
  readonly groupIds: readonly string[]
}

export interface ResolvedPluginCredential extends PluginCredential {
  readonly subject: CredentialSubject | null
}

export interface PluginCredentialInput {
  readonly type: PluginCredentialType
  readonly id?: string
  readonly subjectId: string
  readonly resourceId: string
  readonly name: string
  readonly permissions?: readonly string[]
  readonly createdAt?: number | string
  readonly expiresAt?: number | string | null
  readonly disabled?: boolean
  readonly revokedAt?: number | string | null
}

export type LegacyPluginCredential = Omit<PluginCredentialInput, 'id' | 'type' | 'subjectId'> & { readonly id: string } & (
  { readonly type: 'model-api'; readonly subjectId: string | null; readonly digest: string; readonly token?: never } |
  { readonly type: 'proxy-subscription' | 'proxy-connect'; readonly subjectId: string; readonly token: string; readonly digest?: never }
)

export interface IssuedPluginCredential {
  readonly credential: PluginCredential
  readonly token: string
}

export interface PluginCredentialUsage {
  readonly operation: string
  readonly status: number | null
  readonly durationMs: number
}

export interface PluginCredentialUsagePage {
  readonly summary: Readonly<{ total: number; lastUsedAt: number | null }>
  readonly events: readonly (PluginCredentialUsage & { readonly id: string; readonly time: number })[]
  readonly nextCursor: string | null
}

export interface PersonalCredentialContext {
  readonly principal: CredentialSubject & { readonly credential: { readonly kind: 'session' } }
  readonly credential?: PluginCredential
  readonly input: Readonly<Record<string, unknown>>
}

export type PersonalCredentialAction = 'rotate' | 'disable' | 'enable' | 'revoke' | 'delete' | 'reveal'

export interface PersonalCredentialManagementResult {
  readonly credential?: PluginCredential
  readonly token?: string
  readonly url?: string
  readonly ok?: boolean
}

export interface PersonalCredentialUsageCounts {
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly totalTokens?: number
  readonly images?: number
  readonly videoSeconds?: number
  readonly audioRequests?: number
  readonly toolRequests?: number
}

export interface PersonalCredentialUsageEvent extends PersonalCredentialUsageCounts {
  readonly id: string
  readonly time: number | null
  readonly pluginId?: string
  readonly operation?: string
  readonly model?: string
  readonly route?: string
  readonly method?: string
  readonly status?: number | null | 'pending' | 'unknown' | 'completed' | 'reconciled' | 'failed' | 'cancelled'
  readonly durationMs?: number
}

export interface PersonalCredentialUsagePage {
  readonly summary?: PersonalCredentialUsageCounts & Readonly<{ total?: number; lastUsedAt?: number | null; requests?: number }>
  readonly events: readonly PersonalCredentialUsageEvent[]
  readonly nextCursor?: string | null
}

export interface PersonalCredentialRegistration {
  readonly actions: readonly PersonalCredentialAction[]
  canIssue?(call: PersonalCredentialContext): boolean
  issue?(call: PersonalCredentialContext): IssuedPluginCredential | Promise<IssuedPluginCredential>
  usage?(call: PersonalCredentialContext): PersonalCredentialUsagePage | Promise<PersonalCredentialUsagePage>
  manage?(call: PersonalCredentialContext): PersonalCredentialManagementResult | Promise<PersonalCredentialManagementResult>
}

export interface PlatformCredentials {
  readonly version: 1
  registerType?(localName: string, options: Readonly<{
    label: string | Readonly<Partial<Record<'zh-CN' | 'en', string>>>
    personal?: boolean
  }>): DynamicPluginCredentialType
  get(type: PluginCredentialType, id: string): PluginCredential | null
  list(type: PluginCredentialType): readonly PluginCredential[]
  subject(id: string): CredentialSubject | null
  group(id: string): Readonly<{ id: string; name: string }> | null
  resolve(type: PluginCredentialType, token: string, constraint?: Readonly<{ id?: string; resourceId?: string }>): ResolvedPluginCredential | null
  issue(input: PluginCredentialInput): IssuedPluginCredential
  issueBatch(inputs: readonly PluginCredentialInput[]): readonly IssuedPluginCredential[]
  adoptLegacy(rows: readonly LegacyPluginCredential[]): readonly PluginCredential[]
  rotate(type: PluginCredentialType, id: string): IssuedPluginCredential
  rotateBatch(refs: readonly PluginCredentialRef[]): readonly IssuedPluginCredential[]
  revoke(type: PluginCredentialType, id: string): PluginCredential
  revokeBatch(refs: readonly PluginCredentialRef[]): readonly PluginCredential[]
  rename(type: PluginCredentialType, id: string, name: string): PluginCredential
  setDisabled(type: PluginCredentialType, id: string, disabled: boolean): PluginCredential
  reveal(type: PluginCredentialType, id: string): string | null
  recordUsage?(type: PluginCredentialType, id: string, event: PluginCredentialUsage): boolean
  usage?(type: PluginCredentialType, id: string, options?: Readonly<{ cursor?: number | string; limit?: number }>): PluginCredentialUsagePage
  registerPersonal(type: PluginCredentialType, callbacks: PersonalCredentialRegistration): void
}

export interface ActionPrincipal {
  readonly id: string
  readonly kind: 'user' | 'service'
  readonly permissions: readonly string[]
}

export type ActionSchema = Readonly<Record<string, unknown>> & { readonly type: 'object' }

export interface ActionRegistration {
  readonly exposeToAi?: boolean
  readonly verification?: boolean
  readonly requireHttps?: boolean
  readonly allowLoopbackHttp?: boolean
  readonly permission: string
  readonly title: string
  readonly description: string
  readonly inputSchema: ActionSchema
  readonly outputSchema: ActionSchema
  readonly readOnly: boolean
}

export interface PlatformActions {
  register<Input = unknown>(
    name: string,
    registration: ActionRegistration,
    handler: (call: {
      readonly input: Input
      readonly principal: ActionPrincipal
      readonly trustedOrigin: string | null
      readonly trustedTransport: 'https' | 'http' | 'loopback-development' | null
      readonly signal: AbortSignal
      readonly reauthorize?: () => Promise<boolean>
    }) => unknown,
  ): void
}

export interface ServerPluginScope {
  readonly pluginId: string
  readonly platformActions?: PlatformActions
  readonly pluginState?: PluginState
  readonly credentials?: PlatformCredentials
  readonly notifications?: { send(input: { userId: string; title: string; body: string;
    priority?: 'info' | 'warning' | 'critical'; deliverAt?: number }): { id: string; deliverAt: number } }
  readonly respond?: (status: number, body: unknown, headers?: Record<string, string>) => unknown
  route(relativePath: string, options: RouteOptions, handler: RouteHandler): void
  effect(factory: () => ServerDisposer, label?: string): ServerDisposer
  service<T = unknown>(name: string): T
  provide(name: string, value: unknown): void
}

export interface ServerPluginDefinition<Config = unknown> {
  readonly id: string
  readonly Config?: Component.Base<Config>['Config']
  readonly actions?: boolean
  setup(scope: ServerPluginScope, config: Config): void | ServerDisposer | Promise<void | ServerDisposer>
}

export interface ServerPluginWithActions<Config = unknown> extends ServerPluginDefinition<Config> {
  readonly actions: true
  setup(scope: ServerPluginScope & { readonly platformActions: PlatformActions }, config: Config): void | ServerDisposer | Promise<void | ServerDisposer>
}

export function defineServerPlugin<Config = unknown>(definition: ServerPluginWithActions<Config>): Readonly<ServerPluginWithActions<Config>>
export function defineServerPlugin<Config = unknown>(definition: ServerPluginDefinition<Config>): Readonly<ServerPluginDefinition<Config>>
