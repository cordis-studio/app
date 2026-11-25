import { Context, FiberState, Service } from 'cordis'
import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import browser, { messages } from '../browser.js'
import { createDemoLocale, DemoLocale } from './locale.js'
import { sharedUI } from './shared-ui.js'
import './shell.css'

const context = new Context()
const root = createRoot(document.getElementById('root'))
const locale = createDemoLocale(messages)
let page

const http = Object.freeze({
  version: 1,
  async post(path, input, { signal } = {}) {
    if (path !== 'objects') throw new Error('Unknown vault demo path')
    const response = await fetch('/v1/plugins/private-vault/objects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // Scoped browser routes receive the operation itself as the request body.
      body: JSON.stringify(input),
      credentials: 'same-origin',
      redirect: 'error',
      cache: 'no-store',
      signal,
    })
    if (!response.ok) throw new Error('Vault demo request failed')
    return response.json()
  },
})

class PlatformPages extends Service {
  version = 1

  constructor(ctx) {
    super(ctx, 'platformPages')
  }

  register(descriptor) {
    const ctx = this.ctx
    if (descriptor.label?.key !== 'vault.title' || descriptor.label.fallback !== '私密空间' ||
        typeof descriptor.component !== 'function') {
      throw new Error('Unexpected vault demo page contribution')
    }
    ctx.effect(() => {
      if (page) throw new Error('A vault demo page is already registered')
      page = { ...descriptor, fiber: ctx.fiber }
      return () => { page = undefined }
    })
  }
}

context.provide('platformUI', sharedUI)
context.provide('platformHttp', http)
context.provide('platformI18n', Object.freeze({ version: 1, scope: () => locale.pluginScope }))
await context.use(PlatformPages)
const plugin = context.use(browser)
await plugin
if (page?.fiber.state !== FiberState.ACTIVE) throw new Error('Vault demo browser page failed to mount')
root.render(createElement(DemoLocale, { controller: locale }, createElement(page.component)))

window.addEventListener('pagehide', event => {
  if (event.persisted) return
  root.unmount()
  void context.fiber.dispose()
})
