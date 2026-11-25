import React, { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { createIdentityViews, identityMessages } from '../../plugins/identity/browser.js'
import { passkeyAvailable, performPasskey } from '../../plugins/identity/auth-browser.js'
import * as shared from './shared-ui.jsx'
import { readHttpsCertificate } from './https-certificate.js'
import './ui.css'
import './app.css'
import '../../plugins/identity/identity.css'

const parameters = new URLSearchParams(location.search)
const locale = parameters.get('locale') === 'en' ? 'en' : 'zh-CN'
const useTranslation = () => ({ locale, t(key, values = {}) {
  return (identityMessages[locale][key] ?? key).replace(/\{([a-z]+)\}/g, (_, name) => values[name] ?? '')
} })
const principal = { id: 'synthetic', kind: 'user', credential: { kind: 'session' }, permissions: [] }
window.fixtureCalls = []
window.fixturePasskey = passkeyAvailable
window.fixturePerform = () => performPasskey('authenticate', {}).then(() => 'started', error => error.name)
const personal = {
  async loginOptions() { window.fixtureOptionsResolved = true; return { origin: location.origin, passkeys: !parameters.has('unsupportedServer'), providers: [] } },
  async security() { window.fixtureSecurityResolved = true; return { passkeysSupported: !parameters.has('unsupportedServer'), passkeys: [], providers: [], connections: [] } },
  async profile() { return { username: 'fixture', displayName: null, avatar: null, cover: null, bio: null } },
  async profileVisibility() { return { published: false } },
  async credentials() { return { credentials: [{ type: 'proxy-subscription', issuer: 'proxy-services',
    id: 'fixture', name: 'fixture subscription', permissions: [] }],
  types: [{ type: 'proxy-subscription', issuer: 'proxy-services', actions: ['reveal'], canIssue: false }] } },
  async manageCredential() { return { url: 'synthetic-clipboard-test-value' } },
  async authentication(path) { window.fixtureCalls.push(path); throw new Error('synthetic stop') },
}
const session = { async me() { return { principal } }, async login() {}, async loginWithPasskey() {} }
const { SignIn, PersonalPage } = createIdentityViews({ React, shared, Button: shared.Button,
  invokeAction: async () => ({}), useTranslation, personal, session })

function Fixture() {
  const [certificate, setCertificate] = useState(null)
  useEffect(() => {
    const controller = new AbortController()
    void readHttpsCertificate(controller.signal).then(value => {
      if (!controller.signal.aborted) setCertificate({ ...value,
        ...(parameters.has('bad') && { downloadUrl: parameters.get('bad') }),
        ...(parameters.has('badFingerprint') && { fingerprint: parameters.get('badFingerprint') }),
        ...(parameters.has('badHttps') && { httpsUrl: parameters.get('badHttps') }) })
    }).catch(() => {})
    return () => controller.abort()
  }, [])
  if (parameters.has('security')) return <main><PersonalPage /></main>
  return <main className="sign-in-screen"><div className="cordiss-identity sign-in-card">
    <SignIn checked={!parameters.has('loading')} unavailable={parameters.has('offline')} certificate={certificate} />
  </div></main>
}
createRoot(document.getElementById('root')).render(<Fixture />)
