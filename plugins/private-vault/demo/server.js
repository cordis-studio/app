import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { extname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context, FiberState, Service } from 'cordis'
import { build } from 'vite'
import backend from '../server.js'
import { createMemoryVaultStorage } from '../demo-storage.js'

const apiPath = '/v1/plugins/private-vault/objects'
const pagePath = '/app/plugins/private-vault'
const requiredPermission = 'private-vault:use'
const maxBodyBytes = 3 * 1024 * 1024
const mimeTypes = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
}
const securityHeaders = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' blob:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
}

async function buildDemo() {
  const result = await build({
    build: { target: 'esnext', write: false },
    configFile: false,
    logLevel: 'warn',
    publicDir: false,
    root: fileURLToPath(new URL('.', import.meta.url)),
  })
  const assets = new Map()
  for (const item of result.output) {
    assets.set(`/${item.fileName}`, {
      type: mimeTypes[extname(item.fileName)] ?? 'application/octet-stream',
      bytes: Buffer.from(item.type === 'chunk' ? item.code : item.source),
    })
  }
  return assets
}

function sendError(response, status, error) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify({ error }))
}

async function readInput(request) {
  const contentType = request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase()
  if (contentType !== 'application/json') return { status: 415, error: 'unsupported_media_type' }
  if (Number(request.headers['content-length']) > maxBodyBytes) return { status: 413, error: 'body_too_large' }

  const chunks = []
  let length = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length
    if (length > maxBodyBytes) return { status: 413, error: 'body_too_large' }
    chunks.push(chunk)
  }
  try {
    const input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, length)))
    return { input }
  } catch {
    return { status: 400, error: 'invalid_request' }
  }
}

export async function startVaultDemo() {
  const assets = await buildDemo()
  const context = new Context()
  const ownerId = randomUUID()
  const storage = createMemoryVaultStorage()
  let route
  let actionRegistered = false
  let origin

  class PlatformRoutes extends Service {
    version = 1

    constructor(ctx) {
      super(ctx, 'platformRoutes')
    }

    register(relativePath, access, handler) {
      const ctx = this.ctx
      if (relativePath !== 'objects' || access.method !== 'POST' ||
          access.permission !== requiredPermission || access.body !== 'json' ||
          access.maxBodyBytes !== maxBodyBytes || typeof handler !== 'function') {
        throw new Error('Unexpected vault demo route registration')
      }
      ctx.effect(() => {
        if (route) throw new Error('Vault demo route already mounted')
        route = { fiber: ctx.fiber, handler }
        return () => { route = undefined }
      })
    }
  }

  class PlatformActions extends Service {
    version = 1

    constructor(ctx) {
      super(ctx, 'platformActions')
    }

    register(id, descriptor, handler) {
      const ctx = this.ctx
      if (id !== 'objects' || descriptor.permission !== requiredPermission ||
          descriptor.exposeToAi !== false || typeof handler !== 'function') {
        throw new Error('Unexpected vault demo action registration')
      }
      ctx.effect(() => {
        if (actionRegistered) throw new Error('Vault demo action already mounted')
        actionRegistered = true
        return () => { actionRegistered = false }
      })
    }
  }

  async function handle(request, response) {
    for (const [name, value] of Object.entries(securityHeaders)) response.setHeader(name, value)
    if (request.headers.host !== origin.host) return sendError(response, 403, 'forbidden')
    const path = request.url.split('?', 1)[0]
    if (path === apiPath) {
      if (request.method !== 'POST') {
        response.setHeader('Allow', 'POST')
        return sendError(response, 405, 'method_not_allowed')
      }
      if (request.headers.origin !== origin.origin) return sendError(response, 403, 'forbidden')
      const current = route
      if (current?.fiber.state !== FiberState.ACTIVE) return sendError(response, 503, 'unavailable')
      const body = await readInput(request)
      if (body.error) {
        request.resume()
        return sendError(response, body.status, body.error)
      }
      if (route !== current || current.fiber.state !== FiberState.ACTIVE) return sendError(response, 503, 'unavailable')
      // The demo binds a synthetic browser session after the loopback and origin checks.
      const principal = Object.freeze({ kind: 'user', id: ownerId, credential: Object.freeze({ kind: 'session' }) })
      const result = await current.handler(request, { principal, input: body.input, params: {}, reauthorize: () => true })
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      return response.end(JSON.stringify(result))
    }

    const asset = assets.get(path === '/' || path === pagePath ? '/index.html' : path)
    if (!asset || !['GET', 'HEAD'].includes(request.method)) return sendError(response, 404, 'not_found')
    response.writeHead(200, { 'Content-Type': asset.type, 'Content-Length': asset.bytes.length })
    response.end(request.method === 'HEAD' ? undefined : asset.bytes)
  }

  const server = createServer((request, response) => {
    handle(request, response).catch(() => {
      if (response.headersSent) response.destroy()
      else sendError(response, 500, 'internal_error')
    })
  })
  let closing
  function close() {
    closing ??= (async () => {
      try {
        if (server.listening) {
          await new Promise((resolve, reject) => {
            server.close(error => error ? reject(error) : resolve())
          })
        }
      } finally {
        try {
          await context.fiber.dispose()
        } finally {
          await storage.close()
        }
      }
    })()
    return closing
  }

  try {
    context.provide('platformVaultStorage', storage)
    await context.use(PlatformActions)
    await context.use(PlatformRoutes)
    const fiber = context.use(backend)
    await fiber
    if (fiber.state !== FiberState.ACTIVE || !route || !actionRegistered) throw new Error('Vault demo backend failed to mount')
    await once(server.listen(0, '127.0.0.1'), 'listening')
    origin = new URL(`http://127.0.0.1:${server.address().port}`)
    return { url: new URL(pagePath, origin).href, close }
  } catch (error) {
    await close()
    throw error
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const demo = await startVaultDemo()
  console.log(demo.url)
  process.once('SIGINT', demo.close)
  process.once('SIGTERM', demo.close)
}
