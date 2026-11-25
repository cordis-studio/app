export const supportedLocales: readonly ['zh-CN', 'en']
export type Locale = typeof supportedLocales[number]
export const localeStorageKey: 'cordiss.locale'

export type LocaleCatalogs = Partial<Record<Locale, Readonly<Record<string, string>>>>
export type InterpolationValues = Readonly<Record<string, string | number | bigint | boolean>>
export type LocalizedLabel = string | Readonly<{ key: string; fallback: string }>

export interface LocaleScope {
  getSnapshot(): Locale
  subscribe(listener: () => void): () => void
  t(key: string, values?: InterpolationValues, fallback?: string): string
  formatNumber(value: number | bigint, options?: Intl.NumberFormatOptions): string
  formatDateTime(value: Date | number, options?: Intl.DateTimeFormatOptions): string
  formatRelativeTime(value: number, unit: Intl.RelativeTimeFormatUnit, options?: Intl.RelativeTimeFormatOptions): string
}

export interface LocaleStore {
  getSnapshot(): Locale
  setLocale(locale: string): void
  subscribe(listener: () => void): () => void
  mountScope(id: string, catalogs?: LocaleCatalogs): { scope: LocaleScope; dispose(): void }
  getScope(id: string): LocaleScope | undefined
}

export interface LocaleStoreOptions {
  locale?: string
  fallbackLocale?: string
  preferredLocales?: readonly string[]
  storage?: { getItem(key: string): string | null; setItem(key: string, value: string): void }
  storageKey?: string
  onError?: (error: unknown) => void
}

export function createLocaleStore(options?: LocaleStoreOptions): LocaleStore
export function normalizeLabel(label: unknown): LocalizedLabel
export function localizeLabel(scope: LocaleScope | undefined, label: LocalizedLabel): string
