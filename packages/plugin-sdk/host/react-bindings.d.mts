import type { Context, ReactNode } from 'react'
import type { BrowserComponentResult, BrowserMenu, BrowserPanel, BrowserPermissionCheck, BrowserRegistry } from '../browser/registry.mjs'

export declare const VerifiedActionContext: Context<((id: string, input?: Record<string, unknown>,
  available?: () => boolean) => Promise<Record<string, unknown> | undefined>) | null>

export declare function usePluginNavigation(registry: BrowserRegistry, mayAccess?: BrowserPermissionCheck): readonly BrowserMenu[]
export declare function usePluginComponent<Props = Record<never, never>>(registry: BrowserRegistry, id: string, version: string,
  mayAccess?: BrowserPermissionCheck): BrowserComponentResult<Props>
export declare function PluginRouteOutlet(props: {
  registry: BrowserRegistry
  path: string
  mayAccess?: BrowserPermissionCheck
  fallback?(status: 'not-found' | 'forbidden'): ReactNode
}): ReactNode
export declare function PluginPanels(props: {
  registry: BrowserRegistry
  container: string
  mayAccess?: BrowserPermissionCheck
  renderPanel?(panel: BrowserPanel, node: ReactNode): ReactNode
}): ReactNode
