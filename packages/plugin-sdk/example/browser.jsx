import { defineBrowserPlugin, useBrowserI18n, useVerifiedAction } from '@cordiss/plugin-sdk/browser'
import { useState } from '@cordiss/plugin-sdk/react'
import { Button, TaskProgress } from '@cordiss/plugin-sdk/ui'
import './style.css'

const messages = {
  'zh-CN': { menu: 'SDK 示例', progress: '示例进度', increase: '增加', verifiedIncrease: '验证后增加', settings: '示例设置' },
  en: { menu: 'SDK Example', progress: 'Example progress', increase: 'Increase', verifiedIncrease: 'Verify and increase', settings: 'Example settings' },
}

function Container({ children }) {
  return <section className="sdk-example-page">{children}</section>
}

export default defineBrowserPlugin({
  name: 'sdk-example',
  inject: ['platformBrowser', 'platformI18n'],
  messages,
  apply(ctx) {
    const browser = ctx.platformBrowser
    const verification = browser.verifiedAction('verified-increase')
    const scope = ctx.platformI18n.scope()
    const label = key => ({ key, fallback: messages['zh-CN'][key] })

    function Counter() {
      const i18n = useBrowserI18n(scope)
      const [value, setValue] = useState(0)
      const verify = useVerifiedAction(verification)
      return <>
        <TaskProgress label={i18n.t('progress')} completed={value} total={3} />
        <div className="sdk-example-actions">
          <Button type="button" onClick={() => setValue(current => current + 1)}>{i18n.t('increase')}</Button>
          {verify && <Button type="button" variant="outline" onClick={async () => {
            const result = await verify({ amount: 1 })
            if (result) setValue(current => current + result.amount)
          }}>{i18n.t('verifiedIncrease')}</Button>}
        </div>
      </>
    }

    function SettingsPanel() {
      const i18n = useBrowserI18n(scope)
      return <p>{i18n.t('settings')}</p>
    }

    browser.container({ id: 'example', path: '', component: Container, permissions: ['example:read'] })
    browser.route({ id: 'counter', path: 'counter', component: Counter })
    browser.menu({ id: 'example', route: 'counter', label: label('menu') })
    browser.component({ id: 'counter', version: '1.0.0', component: Counter, permissions: ['example:read'] })
    browser.panel({
      id: 'example-settings', container: 'host:settings', scope: 'settings.integrations',
      label: label('settings'), component: SettingsPanel, permissions: ['example:read'],
    })
  },
})
