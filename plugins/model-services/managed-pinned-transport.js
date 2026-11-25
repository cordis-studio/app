import { createHash, timingSafeEqual, X509Certificate } from 'node:crypto'
import { request as httpsRequest } from 'node:https'
import { Readable } from 'node:stream'
import { checkServerIdentity } from 'node:tls'

// This transport is dedicated to one in-memory identity from one managed
// process generation. No global TLS policy or generic upstream is modified.
export function createPinnedTransport({ origin, certificate }) {
  const base = new URL(origin)
  if (base.protocol !== 'https:' || base.hostname !== '127.0.0.1' || !base.port ||
      base.username || base.password || base.pathname !== '/' || base.search || base.hash) {
    throw new TypeError('Invalid managed proxy origin')
  }
  const pem = Buffer.from(certificate)
  const expected = createHash('sha256').update(new X509Certificate(pem).raw).digest()
  const active = new Set()
  let closed = false

  async function fetch(input, init = {}) {
    if (closed) throw new Error('Managed proxy transport closed')
    const request = new Request(input, init)
    const target = new URL(request.url)
    if (target.origin !== base.origin || target.username || target.password) throw new Error('Invalid managed proxy target')
    if (request.signal.aborted) throw request.signal.reason
    // CLI Proxy normally honors this and sends an uncompressed stream. Fail
    // closed on an unexpected encoding below rather than return corrupt bytes.
    const headers = new Headers(request.headers)
    headers.set('accept-encoding', 'identity')
    return new Promise((resolve, reject) => {
      let settled = false
      const fail = error => { if (!settled) { settled = true; reject(error) } }
      const outgoing = httpsRequest(target, {
        method: request.method,
        headers: Object.fromEntries(headers),
        ca: pem,
        rejectUnauthorized: true,
        agent: false,
        signal: request.signal,
        checkServerIdentity(host, peer) {
          const error = checkServerIdentity(host, peer)
          if (error) return error
          if (!peer.raw) return new Error('Managed proxy certificate unavailable')
          const actual = createHash('sha256').update(peer.raw).digest()
          if (!timingSafeEqual(actual, expected)) return new Error('Managed proxy certificate mismatch')
        },
      }, incoming => {
        const status = incoming.statusCode ?? 0
        if ([301, 302, 303, 307, 308].includes(status)) {
          incoming.destroy()
          fail(new TypeError('Managed proxy redirect rejected'))
          return
        }
        const encoding = String(incoming.headers['content-encoding'] ?? 'identity').trim().toLowerCase()
        if (encoding && encoding !== 'identity') {
          incoming.destroy()
          fail(new Error('Unsupported managed proxy response encoding'))
          return
        }
        try {
          const responseHeaders = new Headers()
          for (let index = 0; index < incoming.rawHeaders.length; index += 2) {
            responseHeaders.append(incoming.rawHeaders[index], incoming.rawHeaders[index + 1])
          }
          const body = [204, 205, 304].includes(status) || request.method === 'HEAD' ? null : Readable.toWeb(incoming)
          if (!body) incoming.resume()
          const response = new Response(body, { status, statusText: incoming.statusMessage, headers: responseHeaders })
          settled = true
          resolve(response)
        } catch (error) {
          incoming.destroy()
          fail(error)
        }
      })
      active.add(outgoing)
      outgoing.once('close', () => active.delete(outgoing))
      outgoing.once('error', fail)
      if (request.body) {
        const body = Readable.fromWeb(request.body)
        body.once('error', error => outgoing.destroy(error))
        outgoing.once('error', () => body.destroy())
        body.pipe(outgoing)
      } else outgoing.end()
    })
  }
  function close() {
    if (closed) return
    closed = true
    for (const request of active) request.destroy(new Error('Managed proxy transport closed'))
    active.clear()
  }
  return { fetch, close }
}
