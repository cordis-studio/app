import type { Component, Context } from 'cordis'
import type { ComponentType, ExoticComponent, ReactNode } from 'react'
import type { PluginManifestInput } from '../sdk/manifest.mjs'
import type { LocaleCatalogs, LocaleStore, LocalizedLabel } from '../shared/i18n.mjs'
import type {} from './i18n.mjs'

export type BrowserPlugin<Config = unknown> = Component.Object<Config> & { readonly messages?: LocaleCatalogs }
export type BrowserPermissionCheck = (permission: string) => boolean
export type BrowserDisposer = () => Promise<void>
declare const verificationReference: unique symbol
export interface VerifiedActionReference { readonly [verificationReference]: never }
export type BrowserComponent<Props = Record<never, never>> = ComponentType<Props> | ExoticComponent<Props>

export interface BrowserContainerProps {
  readonly children?: ReactNode
}

export interface BrowserPageDefinition {
  readonly id: string
  readonly path: string
  readonly scope?: string
  readonly component: BrowserComponent<BrowserContainerProps>
  readonly title?: LocalizedLabel
  readonly icon?: BrowserComponent
  readonly permissions?: readonly string[]
}

export interface BrowserScopeDefinition {
  readonly id: string
  readonly path: string
  readonly parent?: string
  readonly container?: string
  readonly allow?: readonly string[]
  readonly delegate?: readonly string[]
  readonly permissions?: readonly string[]
}

export interface BrowserMenuDefinition {
  readonly id: string
  readonly route: string
  readonly label: LocalizedLabel
  readonly icon?: BrowserComponent
  /** Local ID of a primary menu already registered by this plugin. */
  readonly parent?: string
  /** Optional localized heading within the parent menu. */
  readonly group?: LocalizedLabel
  /** Select this child when opening its parent route. Only one per parent. */
  readonly isDefault?: boolean
}

export interface BrowserPanelDefinition<Props = Record<never, never>> {
  readonly id: string
  readonly container: string
  readonly scope?: string
  readonly label: LocalizedLabel
  readonly component: BrowserComponent<Props>
  readonly icon?: BrowserComponent
  readonly permissions?: readonly string[]
}

/** Presentation-only measurements supplied by the host for dashboard panels. */
export interface DashboardViewport {
  /** Available panel content dimensions in CSS pixels; initially may be zero. */
  readonly width: number
  readonly height: number
  readonly mode: 'desktop' | 'tablet' | 'mobile'
  readonly grid: Readonly<{ x: number; y: number; w: number; h: number; columns: number }>
}

export interface DashboardPanelProps {
  readonly viewport: DashboardViewport
}

export interface DashboardPanelDefinition extends BrowserPanelDefinition<DashboardPanelProps> {
  readonly container: 'host:dashboard'
  readonly scope: 'dashboard.widgets'
  readonly defaultSize?: Readonly<{ w: number; h: number }>
  readonly hasHeading?: boolean
}

export interface FileMenuEntry {
  readonly id: string
  readonly name: string
  readonly kind: 'file' | 'directory'
  readonly size: number | null
  readonly updatedAt: string | null
  readonly capabilities: Readonly<Partial<Record<'download' | 'move' | 'rename' | 'delete', boolean>>>
}

export interface FileMenuContext {
  readonly target: 'entry' | 'path'
  readonly entry: FileMenuEntry | null
  readonly locationId: string | null
  /** Identifies the provider when the path belongs to an external source. */
  readonly locationKind?: 'webdav' | 'google-drive'
  readonly parentId: string | null
  readonly path: string
  readonly principalId: string
}

export interface FileMenuActionProps {
  readonly context: FileMenuContext
  readonly onClose: () => void
  readonly onComplete: () => void
}

export interface FileMenuActionDefinition extends BrowserPanelDefinition<FileMenuActionProps> {
  readonly container: 'host:file-actions' | 'host:path-actions'
  readonly scope: 'files.actions'
  readonly icon: BrowserComponent
  readonly menuGroup?: 'move'
}

export interface FileMenuContribution {
  readonly id: string
  readonly label: string
  readonly icon: BrowserComponent
  readonly component: BrowserComponent<FileMenuActionProps>
  readonly menuGroup?: 'move'
}

export interface BrowserComponentDefinition<Props> {
  readonly id: string
  readonly version: string
  readonly component: BrowserComponent<Props>
  readonly allow?: readonly string[]
  readonly permissions?: readonly string[]
}

export interface BrowserContributionService {
  route(definition: BrowserPageDefinition): BrowserDisposer
  container(definition: BrowserPageDefinition): BrowserDisposer
  scope(definition: BrowserScopeDefinition): BrowserDisposer
  verifiedAction(name: string): VerifiedActionReference
  menu(definition: BrowserMenuDefinition): BrowserDisposer
  panel(definition: FileMenuActionDefinition): BrowserDisposer
  panel(definition: DashboardPanelDefinition): BrowserDisposer
  panel<Props>(definition: BrowserPanelDefinition<Props>): BrowserDisposer
  component<Props>(definition: BrowserComponentDefinition<Props>): BrowserDisposer
  resolveComponent<Props = Record<never, never>>(id: string, version: string, mayAccess?: BrowserPermissionCheck): BrowserComponentResult<Props>
  onDispose(cleanup: () => void | Promise<void>): BrowserDisposer
  subscribe(listener: () => void): () => void
  getSnapshot(): { readonly revision: number }
}

export interface BrowserRoute {
  readonly id: string
  readonly pluginId: string
  readonly href: string
  readonly component: BrowserComponent<BrowserContainerProps>
  readonly title?: string
  readonly icon?: BrowserComponent
  readonly permissions: readonly string[]
}

export type BrowserRouteResult =
  | { readonly status: 'ready'; readonly route: BrowserRoute; readonly containers: readonly BrowserRoute[] }
  | { readonly status: 'not-found' | 'forbidden' }

export interface BrowserMenu {
  readonly id: string
  readonly href: string
  readonly label: string
  readonly icon?: BrowserComponent
  /** The primary entry's route when this menu belongs in its secondary navigation. */
  readonly parentHref?: string
  readonly group?: string
  readonly isDefault?: boolean
}

export interface BrowserPanel {
  readonly id: string
  readonly label: string
  readonly icon?: BrowserComponent
  readonly component: BrowserComponent
  readonly permissions: readonly string[]
  readonly defaultSize?: Readonly<{ w: number; h: number }>
  readonly hasHeading?: boolean
}

export type BrowserComponentResult<Props> =
  | { readonly status: 'ready'; readonly id: string; readonly version: string; readonly component: BrowserComponent<Props> }
  | { readonly status: 'unavailable'; readonly reason: 'missing' | 'version' | 'forbidden' }

export interface BrowserGrants {
  readonly permissions?: readonly string[]
  readonly scopes?: readonly string[]
}

export interface BrowserRegistryOptions {
  readonly context?: Context
  readonly localeStore?: LocaleStore
  readonly hostScopes?: readonly (Omit<BrowserScopeDefinition, 'container'> & { readonly panelsOnly?: boolean })[]
  readonly authorizeHostScope?: (scope: string, pluginId: string) => boolean
  readonly hostContainers?: readonly { readonly id: string; readonly scope: string; readonly permissions?: readonly string[];
    readonly presentation?: 'menu' }[]
  readonly reservedPaths?: readonly string[]
  readonly onError?: (error: unknown) => void
}

export interface BrowserRegistry {
  mount<Config>(manifest: PluginManifestInput, component: Component<Config> | BrowserPlugin<Config>,
    grants?: BrowserGrants, config?: Config): Promise<BrowserDisposer>
  unmount(pluginId: string): Promise<void>
  dispose(): Promise<void>
  subscribe(listener: () => void): () => void
  getSnapshot(): { readonly revision: number }
  resolve(path: string, mayAccess?: BrowserPermissionCheck): BrowserRouteResult
  navigation(mayAccess?: BrowserPermissionCheck): readonly BrowserMenu[]
  panels(containerId: string, mayAccess?: BrowserPermissionCheck): readonly BrowserPanel[]
  component<Props = Record<never, never>>(id: string, version: string, mayAccess?: BrowserPermissionCheck): BrowserComponentResult<Props>
}

export function createBrowserRegistry(options?: BrowserRegistryOptions): Promise<BrowserRegistry>

declare module 'cordis' {
  interface Context {
    readonly platformBrowser: BrowserContributionService
  }
}
