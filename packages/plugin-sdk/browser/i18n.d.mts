import type { Component, Context, Fiber } from 'cordis'
import type { LocaleScope, LocaleStore } from '../shared/i18n.mjs'

interface BrowserI18nMountRecord {
  readonly id: string
  i18n?: LocaleScope
  fiber?: Fiber
}

export interface BrowserI18nService {
  scope(): LocaleScope
}

export declare function createBrowserI18n(pluginScope: symbol, localeStore: LocaleStore): {
  Component: Component
  mount<Config>(context: Context, record: BrowserI18nMountRecord, component: Component<Config>, config?: Config): Fiber
}

declare module 'cordis' {
  interface Context {
    readonly platformI18n: BrowserI18nService
  }
}
