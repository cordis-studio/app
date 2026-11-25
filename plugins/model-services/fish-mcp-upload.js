import { lookup as dnsLookup } from 'node:dns/promises'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIP } from 'node:net'
import { queryTrustedDns } from './fish-mcp-dns.js'

const blocked = new BlockList()
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4], ['168.63.129.16', 32],
]) blocked.addSubnet(address, prefix, 'ipv4')

// Credential revocation has no push notification in the current host. Recheck
// while a PUT is stalled as well as at each write boundary; the caller receives
// the original authorization error instead of a generic abort.
export async function uploadAuthorizedFishInput(upload, url, bytes, contentType, { signal, authorize }) {
  if (typeof upload !== 'function' || typeof authorize !== 'function') throw new TypeError('Upload authorization is required')
  const revoked = new AbortController()
  const combined = AbortSignal.any([signal, revoked.signal].filter(Boolean))
  combined.throwIfAborted()
  authorize()
  let revokedError
  const monitor = setInterval(() => {
    if (revoked.signal.aborted) return
    try { authorize() } catch (error) { revokedError = error; revoked.abort() }
  }, 100)
  monitor.unref?.()
  try { return await upload(url, bytes, contentType, { signal: combined, authorize }) }
  catch (error) { throw revokedError ?? error }
  finally { clearInterval(monitor) }
}

// Fish's upload tool returns a short-lived Cloudflare R2 signature. Never send
// user bytes to a provider-supplied private address or follow a redirect.
export async function uploadFishInput(rawUrl, bytes, contentType, { signal, authorize, resolve = dnsLookup, request = httpsRequest,
  socketPath = process.env.CORDISS_PROXY_DNS_SOCKET, dnsToken = process.env.CORDISS_PROXY_DNS_TOKEN ?? '', queryDns = queryTrustedDns } = {}) {
  let url
  try { url = new URL(rawUrl) } catch { throw new Error('invalid_upload_url') }
  if (typeof rawUrl !== 'string' || rawUrl.length > 8192 || /[\s\\\p{Cc}]/u.test(rawUrl) || url.protocol !== 'https:' ||
      url.username || url.password || url.hash || url.port && url.port !== '443' ||
      !/^[a-z0-9-]+\.r2\.cloudflarestorage\.com$/i.test(url.hostname) ||
      !Buffer.isBuffer(bytes) || !bytes.length || bytes.length > 20 * 1024 * 1024 ||
      typeof contentType !== 'string' || !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(contentType) ||
      authorize !== undefined && typeof authorize !== 'function') throw new Error('invalid_upload')
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(120000)].filter(Boolean))
  const check = () => { deadline.throwIfAborted(); authorize?.() }
  check()
  const resolution = resolve(url.hostname, { all: true, family: 4, verbatim: true }).catch(() => [])
  let abortDns
  const cancelled = new Promise((_, reject) => {
    abortDns = () => reject(new Error('upload_unavailable'))
    if (deadline.aborted) abortDns()
    else deadline.addEventListener('abort', abortDns, { once: true })
  })
  let addresses
  try {
    addresses = await Promise.race([resolution, cancelled])
  } finally { deadline.removeEventListener('abort', abortDns) }
  const fakeOnly = addresses?.length && addresses.every(item => item.family === 4 && /^198\.(?:18|19)\./.test(item.address))
  if (socketPath && (!addresses?.length || fakeOnly)) addresses = await queryDns(socketPath, url.hostname, deadline, dnsToken)
  if (!Array.isArray(addresses) || !addresses.length || addresses.some(item =>
    item.family !== 4 || isIP(item.address) !== 4 || blocked.check(item.address, 'ipv4'))) throw new Error('invalid_upload_address')
  check()
  await new Promise((resolveResult, reject) => {
    let done = false, pump, scheduled
    const finish = error => {
      if (done) return
      done = true; deadline.removeEventListener('abort', abort)
      if (pump) req.removeListener('drain', pump)
      if (scheduled) clearImmediate(scheduled)
      if (error) reject(error); else resolveResult()
    }
    const req = request(url, { method: 'PUT', headers: { 'Content-Type': contentType, 'Content-Length': bytes.length },
      servername: url.hostname, family: 4, autoSelectFamily: false, agent: false,
      lookup: (_hostname, _options, callback) => callback(null, addresses[0].address, 4) }, response => {
      response.resume()
      response.on('error', () => finish(new Error('upload_unavailable')))
      response.on('end', () => finish(response.statusCode >= 200 && response.statusCode < 300 ? null : new Error('upload_failed')))
    })
    const abort = () => { req.destroy(); finish(new Error('upload_unavailable')) }
    req.on('error', () => finish(new Error('upload_unavailable')))
    if (deadline.aborted) abort()
    else {
      deadline.addEventListener('abort', abort, { once: true })
      if (!authorize) { req.end(bytes); return }
      let offset = 0
      pump = function () {
        if (done) return
        try {
          check()
          if (offset === bytes.length) { req.end(); return }
          const end = Math.min(offset + 64 * 1024, bytes.length)
          const writable = req.write(bytes.subarray(offset, end))
          offset = end
          if (writable) scheduled = setImmediate(pump)
          else req.once('drain', pump)
        } catch (error) { req.destroy(); finish(error) }
      }
      pump()
    }
  })
}
