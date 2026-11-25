import { validateManifest } from '@cordiss/plugin-sdk'
import { defineBrowserPlugin, useBrowserI18n } from '@cordiss/plugin-sdk/browser'
import { createLocaleStore } from '@cordiss/plugin-sdk/i18n'
import { defineServerPlugin } from '@cordiss/plugin-sdk/server'
import { createBrowserRegistry } from '@cordiss/plugin-sdk/host/browser'
import { createSharedUi } from '@cordiss/plugin-sdk/host/ui'
import type { Avatar, Button, ResourceTable, SchemaForm } from '@cordiss/plugin-sdk/ui'
import type { ComponentProps } from 'react'

const manifest = validateManifest({
  id: 'test', version: '1.0.0', sdkVersion: '1.0.0', entries: { browser: 'dist/browser.mjs' },
})
const browserPlugin = defineBrowserPlugin({
  inject: ['platformBrowser', 'platformI18n'],
  messages: { 'zh-CN': { title: '标题' }, en: { title: 'Title' } },
  apply(ctx) {
    const scope = ctx.platformI18n.scope()
    function Home() {
      const i18n = useBrowserI18n(scope)
      return i18n.t('title')
    }
    ctx.platformBrowser.route({ id: 'home', path: 'home', component: Home })
    ctx.platformBrowser.menu({ id: 'home', route: 'home', label: { key: 'title', fallback: 'Title' } })
    ctx.platformBrowser.route({ id: 'history', path: 'history', component: Home })
    ctx.platformBrowser.menu({ id: 'history', route: 'history', parent: 'home', label: 'History' })
  },
})
const registry = await createBrowserRegistry({ localeStore: createLocaleStore() })
await registry.mount(manifest, browserPlugin)
const parentHref: string | undefined = registry.navigation().find(entry => entry.id === 'test:history')?.parentHref
await registry.dispose()

defineServerPlugin({
  id: 'test',
  actions: true,
  setup(ctx) {
    ctx.platformActions.register('read', {
      permission: 'test:read', exposeToAi: true, readOnly: true, title: 'Read', description: 'Read details',
      inputSchema: { type: 'object' }, outputSchema: { type: 'object' },
    }, ({ principal }) => ({ owner: principal.id }))
  },
})

declare const hostButton: typeof Button
const ui = createSharedUi({ Button: hostButton })
const tableBinding: typeof ResourceTable = ui.ResourceTable
const formBinding: typeof SchemaForm = ui.SchemaForm
const avatarBinding: typeof Avatar = ui.Avatar
const avatarProps: ComponentProps<typeof Avatar> = { name: 'Example', kind: 'service', status: { label: 'Enabled', tone: 'success' } }
void [tableBinding, formBinding, avatarBinding, avatarProps, parentHref]
