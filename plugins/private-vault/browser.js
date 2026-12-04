import { createElement, useSyncExternalStore } from 'react'
import { createVaultClient } from './client.js'
import { vaultMessages } from './messages.js'
import { Credentials, VaultGlyph, VaultPage } from './vault-page.js'
import './vault.css'

export { Credentials as VaultCredentials, VaultGlyph, VaultPage }
export { registerVaultFileActions } from './file-action-panel.js'
export { vaultMessages as messages, useDefaultVaultTranslation } from './messages.js'

function translationHook(scope) {
  return function useScopedTranslation() {
    const locale = useSyncExternalStore(scope.subscribe, scope.getSnapshot, scope.getSnapshot)
    return { locale, t: scope.t, formatNumber: scope.formatNumber, formatDateTime: scope.formatDateTime }
  }
}

export function createVaultBrowser({ useTranslation } = {}) {
  const inject = ['platformPages', 'platformHttp', 'platformUI']
  if (!useTranslation) inject.push('platformI18n')
  return {
    name: 'private-vault-browser',
    messages: vaultMessages,
    inject,
    apply(ctx) {
      const http = ctx.platformHttp
      const ui = ctx.platformUI
      const translate = useTranslation ?? translationHook(ctx.platformI18n.scope())
      const client = createVaultClient({
        request: (input, options) => http.post('objects', input, options),
      })
      ctx.platformPages.register({
        label: { key: 'vault.title', fallback: vaultMessages['zh-CN']['vault.title'] },
        component: () => createElement(VaultPage, { client, ui, useTranslation: translate }),
      })
    },
  }
}

export default createVaultBrowser()
