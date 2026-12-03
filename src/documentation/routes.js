import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { readBuiltinDocumentation } from './builtins.js'
import { describe, filterDocumentation, openWorkspaceScript, rawDirectory, renderSite, sortServices } from './site.js'
import { agentDirectory, agentIndex, forAudience, pageAudience, publicationLinks } from './paths.js'

const plain = 'text/plain; charset=utf-8'
const html = 'text/html; charset=utf-8'
const json = 'application/json; charset=utf-8'
const policy = "default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"
const workspacePolicy = policy + "; script-src 'sha256-" + createHash('sha256').update(openWorkspaceScript).digest('base64') + "'"

export async function createDocumentationHandler({ listPlugins, origin }) {
  // Only explicitly published package content is passed to the renderer. URL
  // segments select an in-memory record; no request is resolved on disk.
  const [builtins, theme, readerStyles, siteStyles] = await Promise.all([
    readBuiltinDocumentation(),
    readFile(new URL('../../web/src/workspace-theme.css', import.meta.url), 'utf8'),
    readFile(new URL('reader.css', import.meta.url), 'utf8'),
    readFile(new URL('site.css', import.meta.url), 'utf8'),
  ])
  const css = [theme, readerStyles, siteStyles].join('\n')
  const siteOrigin = origin ? new URL(origin).origin : ''

  return async function serveDocumentation(request, response, path, hasWorkspaceSession) {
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
    const search = new URLSearchParams(request.url.split('?').slice(1).join('?'))
    const q = search.get('q')?.trim().slice(0, 200) ?? ''
    const requestedAudience = search.get('audience') === 'agent' ? 'agent' : 'human'
    async function servePage(service, page, query) {
      // A signed-in browser can open the same article within the workspace.
      // Plain HTTP readers and script-free browsers receive the full document.
      const inWorkspace = Boolean(request.headers.cookie && !request.headers.authorization && await hasWorkspaceSession?.())
      const { raw, index } = publicationLinks(service, page, page ? pageAudience(page) : requestedAudience)
      const sourceType = page?.path.endsWith('.json') ? 'application/json' : 'text/plain'
      return send(200, html, renderSite(services, service, page, query, inWorkspace, requestedAudience), {
        Link: `<${raw}>; rel="alternate"; type="${sourceType}", <${index}>; rel="index"`,
        Vary: 'Cookie, Authorization', 'Cache-Control': 'private, no-cache',
        'Content-Security-Policy': inWorkspace ? workspacePolicy : policy,
      })
    }
    if (route === '/docs/ai' || route.startsWith(agentDirectory)) {
      const catalog = filterDocumentation(forAudience(services, 'agent'), q)
      if (route === agentIndex) {
        return send(200, json, JSON.stringify({ version: 1, audience: 'agent', services: catalog.map(s => describe(s, siteOrigin, true)) }, null, 2) + '\n')
      }
      if (route === '/docs/ai') return send(200, plain, rawDirectory(catalog, siteOrigin, { agentOnly: true }))
      const service = catalog.find(item => item.id === route.slice(agentDirectory.length))
      return service ? send(200, plain, rawDirectory([service], siteOrigin, { single: true, agentOnly: true })) : send(404, plain, 'Not found\n')
    }
    if (route === '/docs/index.json') {
      return send(200, json, JSON.stringify({ version: 1, services: filterDocumentation(services, q).map(s => describe(s, siteOrigin)) }, null, 2) + '\n')
    }
    if (route === '/docs/raw') return send(200, plain, rawDirectory(services, siteOrigin))
    if (route === '/docs') {
      return servePage(null, null, q)
    }

    const [, , view, id, ...segments] = path.split('/')
    if (view !== 'services' && view !== 'raw') return send(404, plain, 'Not found\n')
    const service = services.find(item => item.id === id)
    if (!service) return send(404, plain, 'Not found\n')
    const filename = segments.join('/')
    const page = filename ? service.pages.find(item => item.path === filename) : undefined
    if (filename && !page) return send(404, plain, 'Not found\n')
    if (view === 'raw') return send(200, page?.path.endsWith('.json') ? json : plain, page ? page.content : rawDirectory([service], siteOrigin, { single: true }))
    return servePage(service, page, '')
  }
}
