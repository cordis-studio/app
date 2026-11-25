import { createLocaleStore } from '@cordiss/plugin-sdk/i18n'
import { useSyncExternalStore } from 'react'
import { hostMessages } from './host-messages.js'

const browser = globalThis.navigator
export const localeStore = createLocaleStore({
  preferredLocales: [...(browser?.languages ?? []), browser?.language],
})
export const initialLocale = localeStore.getSnapshot()
const { scope: hostTranslations } = localeStore.mountScope('host', hostMessages)

export function useLocale() {
  return useSyncExternalStore(localeStore.subscribe, localeStore.getSnapshot, localeStore.getSnapshot)
}

export function useTranslation() {
  const locale = useLocale()
  const { t, formatNumber, formatDateTime, formatRelativeTime } = hostTranslations
  return { locale, t, formatNumber, formatDateTime, formatRelativeTime }
}
