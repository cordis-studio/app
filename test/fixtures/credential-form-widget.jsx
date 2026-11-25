import React, { createContext, useContext, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import * as Icons from 'lucide-react'
import { createSharedUi } from '@cordiss/plugin-sdk/host/ui'
import '@cordiss/plugin-sdk/host/ui.css'
import { createCredentialViews } from '../../plugins/identity/credential-browser.js'
import { identityMessages } from '../../plugins/identity/messages.js'
import { Select } from '../../web/src/components/ui/select.jsx'
import { Dialog, DialogPanel } from '../../web/src/components/ui/dialog.jsx'
import { Popover, PopoverTrigger, PopoverContent } from '../../web/src/components/ui/popover.jsx'
import '../../plugins/identity/identity.css'

const provider = (type, issuer, canIssue, available = true) => ({ type, issuer, canIssue, available, actions: [] })
const platform = { ...provider('platform-api', 'identity', true), actions: ['rotate'] }
const model = provider('model-api', 'model-services', true)
const nonIssuingProxy = provider('proxy-subscription', 'proxy-services', false)
const unavailable = provider('fixture-service.fixture-key', 'fixture-service', true, false)
let types = [platform, nonIssuingProxy, unavailable]
let credentials = []
const fixture = { attempted: 0, reads: 0, issued: [], managed: [] }
window.credentialFixture = fixture
fixture.selectModelPolicy = state => {
  types = [platform, nonIssuingProxy, unavailable, ...(state === 'absent' ? [] : [{ ...model, canIssue: state === 'enabled' }])]
  window.dispatchEvent(new Event('focus'))
}

const Locale = createContext('zh-CN')
function useTranslation() {
  const locale = useContext(Locale)
  return { locale, t: (key, values = {}) => (identityMessages[locale]?.[key] ?? key)
    .replace(/\{(\w+)\}/g, (match, name) => values[name] ?? match) }
}

const kit = { ...createSharedUi({ Button: 'button', Select }), Dialog, DialogPanel, Popover, PopoverTrigger, PopoverContent }
const native = createSharedUi({ Button: 'button' })
const { CredentialsSection } = createCredentialViews({
  React, Button: 'button', shared: kit, icons: Icons, useTranslation,
  personal: {
    async credentials() { fixture.reads++; return { credentials, types } },
    async issueCredential(input) {
      fixture.attempted++
      fixture.issued.push(input)
      const credential = { ...input, id: 'synthetic-key', issuer: 'identity' }
      credentials = [credential]
      return { credential }
    },
    async manageCredential(input) {
      fixture.managed.push(input)
      const credential = { ...credentials[0], permissions: input.permissions }
      credentials = [credential]
      return { credential }
    },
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
const initialPermissions = ['storage:read', 'example:read', 'fixture:unknown', 'identity:test',
  ...Array.from({ length: 36 }, (_, index) => `fixture:scope-${String(index).padStart(2, '0')}`)]
fixture.initialPermissions = initialPermissions
const enumerated = { type: 'string', enum: ['blue', 'green'], optionLabels: ['Blue', 'Green'], placeholder: 'Choose a color' }

function EnumDemo({ name, form, required }) {
  const [value, setValue] = useState(required ? {} : { choice: 'blue' })
  return <form.SchemaForm schema={{ type: 'object', ...(required && { required: ['choice'] }), properties: {
    choice: { ...enumerated, title: name, ...(required ? {} : { placeholder: 'Clear choice' }) },
  } }} value={value} onChange={next => { setValue(next); fixture[name] = next.choice ?? null }}
  onSubmit={() => {}} submitLabel="Fixture submit" />
}

function Fixture() {
  const [locale, setLocale] = useState('zh-CN')
  const [permissions, setPermissions] = useState(initialPermissions)
  fixture.locale = value => { document.documentElement.lang = value; setLocale(value) }
  fixture.setPermissions = setPermissions
  return <Locale.Provider value={locale}>
    <section style={{ display: 'flex', flexDirection: 'column', maxWidth: '100%', height: 'min(700px, 90vh)' }}>
      <CredentialsSection principal={{ id: 'fixture', permissions }} onExpired={onExpired} onDetailChange={() => {}} />
    </section>
    <EnumDemo name="Required shared" form={kit} required />
    <EnumDemo name="Optional shared" form={kit} />
    <EnumDemo name="Required native" form={native} required />
  </Locale.Provider>
}

createRoot(document.getElementById('root')).render(<Fixture />)
