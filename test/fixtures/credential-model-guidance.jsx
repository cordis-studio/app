import React, { createContext, useContext, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import * as Icons from 'lucide-react'
import { createSharedUi } from '@cordiss/plugin-sdk/host/ui'
import '@cordiss/plugin-sdk/host/ui.css'
import { createCredentialViews } from '../../plugins/identity/credential-browser.js'
import { identityMessages } from '../../plugins/identity/messages.js'
import { Select } from '../../web/src/components/ui/select.jsx'
import '../../plugins/identity/identity.css'

const provider = (type, issuer, canIssue, available = true) => ({ type, issuer, canIssue, available, actions: [] })
const platform = provider('platform-api', 'identity', true)
const model = provider('model-api', 'model-services', true)
let types = [platform], credentials = [], failure = false
const fixture = { attempted: 0, reads: 0 }
window.credentialFixture = fixture
fixture.scenario = state => {
  failure = state === 'failure'
  credentials = state === 'legacy' ? [{ type: 'model-api', issuer: 'model-services', id: 'legacy-key',
    name: 'Legacy key', permissions: [], createdAt: 1, expiresAt: null, revokedAt: null, disabled: false, generation: 1 }] : []
  types = state === 'none' ? [] : state === 'model-only' ? [model]
    : state === 'enabled' ? [platform, model]
      : state === 'legacy' ? [platform, { ...model, canIssue: false }]
        : state === 'unavailable' ? [platform, { ...model, available: false }]
          : [platform]
  window.dispatchEvent(new Event('focus'))
}


const Locale = createContext('zh-CN')
function useTranslation() {
  const locale = useContext(Locale)
  return { locale, t: (key, values = {}) => (identityMessages[locale]?.[key] ?? key)
    .replace(/\{(\w+)\}/g, (match, name) => values[name] ?? match) }
}

const kit = createSharedUi({ Button: 'button', Select })
const { CredentialsSection } = createCredentialViews({
  React, Button: 'button', shared: kit, icons: Icons, useTranslation,
  personal: {
    async credentials() { fixture.reads++; if (failure) throw Object.assign(new Error('fixture unavailable'), { status: 503 }); return { credentials, types } },
    async issueCredential() { fixture.attempted++; throw new Error('Fixture does not issue credentials') },
  },
  useAction: () => ({ pending: false, error: undefined, clear() {}, async run(task, success) {
    try { const result = await task(new AbortController().signal); success(result); return true }
    catch { return false }
  } }),
  useAutoReload(load, enabled) {
    useEffect(() => {
      if (!enabled) return
      window.addEventListener('focus', load)
      return () => window.removeEventListener('focus', load)
    }, [load, enabled])
  },
  useWorkspaceBreadcrumbs: () => false,
})
const onExpired = () => {}
const principal = { id: 'fixture', permissions: ['storage:read', 'example:read', 'fixture:unknown', 'identity:test',
  ...Array.from({ length: 36 }, (_, index) => `fixture:scope-${String(index).padStart(2, '0')}`)] }
function Fixture() {
  const [locale, setLocale] = useState('zh-CN')
  fixture.locale = value => { document.documentElement.lang = value; setLocale(value) }
  return <Locale.Provider value={locale}>
    <section style={{ display: 'flex', flexDirection: 'column', maxWidth: '100%', height: 'min(700px, 90vh)' }}>
      <CredentialsSection principal={principal} onExpired={onExpired} onDetailChange={() => {}} />
    </section>
  </Locale.Provider>
}

createRoot(document.getElementById('root')).render(<Fixture />)
