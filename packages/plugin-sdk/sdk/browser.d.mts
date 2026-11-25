import type { BrowserPlugin, VerifiedActionReference } from '../browser/registry.mjs'
import type { Locale, LocaleScope } from '../shared/i18n.mjs'
export type * from '../browser/registry.mjs'
export type { LocaleScope, LocaleCatalogs, LocalizedLabel } from '../shared/i18n.mjs'

export declare function defineBrowserPlugin<T = unknown>(plugin: BrowserPlugin<T>): BrowserPlugin<T>
export declare function useBrowserI18n(scope: LocaleScope): LocaleScope & { readonly locale: Locale }
export type VerifyAction = <Result extends Record<string, unknown> = Record<string, unknown>>(
  input?: Record<string, unknown>,
) => Promise<Result | undefined>
export declare function useVerifiedAction(reference: VerifiedActionReference): VerifyAction | null
