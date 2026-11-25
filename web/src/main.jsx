import React from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import { readAuthenticationReturn } from '@personal-platform/identity-plugin/auth-browser'
import App from './App.jsx'
import VerifiedActions from './VerifiedActions.jsx'
import { localeStore } from './i18n.js'
import { watchInstallation } from './install.js'
import { createPlatformBrowser } from './platform-browser.jsx'
import { createBrowserHost } from './runtime.js'
import { initializeTheme } from './theme-preference.js'
import { canonicalizeWorkspaceLocation } from './workspace-routes.js'
import './ui.css'

function updateDocumentLanguage() {
  document.documentElement.lang = localeStore.getSnapshot()
}

initializeTheme()
const authOutcome = readAuthenticationReturn()
if (authOutcome === 'verification') window.close()
canonicalizeWorkspaceLocation()
updateDocumentLanguage()
const unsubscribeLocale = localeStore.subscribe(updateDocumentLanguage)
const installation = watchInstallation()
const host = await createBrowserHost({ localeStore })
const platform = await createPlatformBrowser(host, { authOutcome })

const root = createRoot(document.getElementById('root'))
root.render(<BrowserRouter><VerifiedActions>
  <App dashboard={host.dashboard} activity={host.activity} installation={installation} platform={platform} />
</VerifiedActions></BrowserRouter>)

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(error => {
    console.warn('CordisS service worker registration failed', error)
  })
}

window.addEventListener('pagehide', event => {
  if (event.persisted) return
  root.unmount()
  unsubscribeLocale()
  installation.dispose()
  void platform.dispose().finally(() => host.dispose())
})
