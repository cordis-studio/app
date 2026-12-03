import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { readBuiltinDocumentation } from './builtins.js'
import { describe, rawDirectory, renderSite, serviceLinks, sortServices } from './site.js'

const plain = 'text/plain; charset=utf-8'
const html = 'text/html; charset=utf-8'
const json = 'application/json; charset=utf-8'
const policy = "default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"

export async function createDocumentationHandler({ listPlugins, origin }) {
  // Only explicitly published package content is passed to the renderer. URL
  // segments select an in-memory record; no request is resolved on disk.
  const [builtins, css] = await Promise.all([
    readBuiltinDocumentation(),
    readFile(new URL('site.css', import.meta.url), 'utf8'),
  ])
  const siteOrigin = origin ? new URL(origin).origin : ''

  return function serveDocumentation(request, response, path) {
    if (path !== '/docs' && !path.startsWith('/docs/')) return false

    function send(status, type, content, extra) {
      const body = Buffer.from(content)
      const headers = { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-cache', 'Content-Security-Policy': policy, 'Referrer-Policy': 'no-referrer', ...extra }
      if (status === 200) {
        const etag = '"' + createHash('sha256').update(body).digest('base64url') + '"'
        headers.ETag = etag
        if (request.headers['if-none-match'] === etag) {
          response.writeHead(304, headers)
          response.end()
          return true
        }
      }
      response.writeHead(status, { ...headers, 'Content-Length': body.length })
      response.end(request.method === 'HEAD' ? undefined : body)
      return true
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') return send(405, plain, 'Method not allowed\n', { Allow: 'GET, HEAD' })
    if (path === '/docs/site.css') return send(200, 'text/css; charset=utf-8', css)
    const services = sortServices([...builtins, ...listPlugins().filter(plugin => !builtins.some(core => core.id === plugin.id))])
    const route = path.replace(/\/$/, '')
    if (route === '/docs/index.json') {
      return send(200, json, JSON.stringify({ version: 1, services: services.map(s => describe(s, siteOrigin)) }, null, 2) + '\n')
    }
    if (route === '/docs/raw') return send(200, plain, rawDirectory(services, siteOrigin))
    if (route === '/docs') {
      const q = new URLSearchParams(request.url.split('?').slice(1).join('?')).get('q') ?? ''
      return send(200, html, renderSite(services, null, null, q.slice(0, 200)), { Link: '</docs/raw/>; rel="alternate"; type="text/plain", </docs/index.json>; rel="index"' })
    }

    const [, , view, id, ...segments] = path.split('/')
    if (view !== 'services' && view !== 'raw') return send(404, plain, 'Not found\n')
    const service = services.find(item => item.id === id)
    if (!service) return send(404, plain, 'Not found\n')
    const filename = segments.join('/')
    const page = filename ? service.pages.find(item => item.path === filename) : undefined
    if (filename && !page) return send(404, plain, 'Not found\n')
    if (view === 'raw') return send(200, page?.path.endsWith('.json') ? json : plain, page ? page.content : rawDirectory([service], siteOrigin, true))
    return send(200, html, renderSite(services, service, page, ''), { Link: '<' + serviceLinks(id).raw + filename + '>; rel="alternate"' })
  }
}
