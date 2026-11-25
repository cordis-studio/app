import React from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import * as icons from 'lucide-react'
import App from '../../web/src/App.jsx'
import * as shared from '../../web/src/shared-ui.jsx'
import { createBrowserHost } from '../../web/src/runtime.js'
import { createPlatformBrowser } from '../../web/src/platform-browser.jsx'
import { localeStore } from '../../web/src/i18n.js'
import { createIdentityViews } from '../../plugins/identity/browser.js'
import '../../web/src/ui.css'
import '../../plugins/identity/identity.css'

const variant = new URLSearchParams(location.search).get('client') ?? 'host'
history.replaceState(null, '', '/app/plugins/identity/me?tab=credentials')
const fixture = { mode: 'ok', subject: 'synthetic-a', logoutMode: 'ok', meCalls: 0, issued: 0, pending: [] }
window.sessionRefreshFixture = fixture
const principal = () => ({ id: fixture.subject, kind: 'user', username: fixture.subject,
  credential: { kind: 'session' }, permissions: ['identity:keys:self', 'storage:read'], groupIds: [] })
const ok = value => new Response(JSON.stringify(value), { status: 200, headers: { 'Content-Type': 'application/json' } })
const failure = status => new Response(JSON.stringify({ error: 'unavailable' }), { status, headers: { 'Content-Type': 'application/json' } })
const profile = () => ({ username: fixture.subject, displayName: null, avatar: null, cover: null, bio: null })
window.fetch = async (input, options = {}) => {
  const path = new URL(typeof input === 'string' ? input : input.url ?? input.href, location.origin).pathname
  if (path === '/_cordiss/plugins') return ok({ plugins: [] })
  if (path === '/v1/status') return ok({ status: 'ok' })
  if (path === '/v1/system/preferences') return ok({ subjectId: fixture.subject, preferences: {} })
  if (path === '/v1/system/inbox') return ok({ messages: [], unread: 0, canManage: false })
  if (path === '/v1/plugins/identity/me') {
    fixture.meCalls++
    const mode = fixture.mode
    if (mode === 'network') throw new TypeError('synthetic network failure')
    if (mode === '503' || mode === '401' || mode === '403') return failure(Number(mode))
    if (mode === 'invalid') return ok({ invalid: true })
    if (mode === 'other-invalid') return ok({ principal: { ...principal(), id: 'synthetic-other' }, profile: { avatar: 3 } })
    if (mode === 'null') return ok({ principal: null })
    if (mode === 'hold') return new Promise(resolve => fixture.pending.push({ resolve, principal: principal(), profile: profile() }))
    return ok({ principal: principal(), profile: profile() })
  }
  if (path === '/v1/plugins/identity/logout') {
    if (fixture.logoutMode === '503') return failure(503)
    fixture.mode = 'null'
    return ok({ ok: true })
  }
  if (path === '/v1/plugins/identity/login-options') return ok({ origin: location.origin, providers: [], passkeys: false })
  if (path === '/v1/plugins/identity/me/profile') return ok(profile())
  if (path === '/v1/plugins/identity/me/credentials' && (options.method ?? 'GET') === 'GET') {
    return ok({ types: [{ type: 'platform-api', issuer: 'identity', canIssue: true, actions: [] }], credentials: [] })
  }
  if (path === '/v1/plugins/identity/me/credentials' && options.method === 'POST') {
    fixture.issued++
    const body = JSON.parse(options.body)
    return ok({ credential: { type: 'platform-api', issuer: 'identity', id: 'synthetic-key', name: body.name,
      permissions: body.permissions, createdAt: 1 }, token: 'in-memory-only-secret-marker' })
  }
  return ok({})
}
fixture.focus = () => window.dispatchEvent(new Event('focus'))
fixture.release = (old = false) => {
  const pending = fixture.pending.splice(0)
  for (const item of pending) item.resolve(ok(old ? { principal: item.principal, profile: item.profile } : { principal: principal(), profile: profile() }))
}
fixture.remote = () => { const channel = new BroadcastChannel('cordiss.session.changed.v1'); channel.postMessage({ changed: true }); setTimeout(() => channel.close(), 0) }

const root = createRoot(document.getElementById('root'))
if (variant === 'host') {
  const host = await createBrowserHost({ localeStore })
  const platform = await createPlatformBrowser(host)
  fixture.session = platform.session
  fixture.refresh = () => { void platform.session.me().catch(() => {}) }
  fixture.logout = () => { void platform.session.logout().catch(() => {}) }
  const installation = { subscribe: () => () => {}, getSnapshot: () => false }
  root.render(<BrowserRouter><App dashboard={host.dashboard} activity={host.activity} installation={installation} platform={platform} /></BrowserRouter>)
} else {
  const custom = variant === 'custom' ? {
    async me({ signal } = {}) {
      const response = await fetch('/v1/plugins/identity/me', { signal })
      if (!response.ok) throw Object.assign(new Error('fixture error'), { status: response.status })
      return response.json()
    },
    getSnapshot: () => ({ custom: true }),
    subscribe: () => () => {},
  } : undefined
  const ui = { ...shared, PageFormActions: undefined }
  const views = createIdentityViews({ React, Button: shared.Button, shared: ui, icons, invokeAction: () => {},
    ...(custom && { session: custom }) })
  root.render(<section style={{ height: '90vh' }}><views.PersonalPage /></section>)
}
