import { lookup as dnsLookup } from 'node:dns/promises'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIP } from 'node:net'
import { Transform } from 'node:stream'
import { queryTrustedDns } from './fish-mcp-dns.js'

const blocked = new BlockList()
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4], ['168.63.129.16', 32],
]) blocked.addSubnet(address, prefix, 'ipv4')
const maximum = 512 * 1024 * 1024

// Media URLs remain server-side. Resolve and pin public IPv4 before requesting
// them; do not follow redirects or trust an unbounded upstream response.
export async function openFishMedia(rawUrl, { signal, resolve = dnsLookup, request = httpsRequest,
  socketPath = process.env.CORDISS_PROXY_DNS_SOCKET, dnsToken = process.env.CORDISS_PROXY_DNS_TOKEN ?? '', queryDns = queryTrustedDns } = {}) {
  let url
  try { url = new URL(rawUrl) } catch { throw new Error('invalid_media_url') }
  if (typeof rawUrl !== 'string' || rawUrl.length > 8192 || /[\s\\\p{Cc}]/u.test(rawUrl) || url.protocol !== 'https:' ||
      url.username || url.password || url.hash || url.port && url.port !== '443' || isIP(url.hostname) ||
      !url.hostname.includes('.') || !url.hostname.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)) ||
      /(?:^|\.)(?:localhost|local|internal|home|lan|onion|arpa)$/i.test(url.hostname)) throw new Error('invalid_media_url')
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(300000)].filter(Boolean))
  deadline.throwIfAborted()
  let addresses = await Promise.race([
    resolve(url.hostname, { all: true, family: 4, verbatim: true }).catch(() => []),
    new Promise((_, reject) => deadline.addEventListener('abort', () => reject(new Error('media_unavailable')), { once: true })),
  ])
  const fakeOnly = addresses?.length && addresses.every(item => item.family === 4 && /^198\.(?:18|19)\./.test(item.address))
  if (socketPath && (!addresses?.length || fakeOnly)) addresses = await queryDns(socketPath, url.hostname, deadline, dnsToken)
  if (!Array.isArray(addresses) || !addresses.length || addresses.some(item =>
    item.family !== 4 || isIP(item.address) !== 4 || blocked.check(item.address, 'ipv4'))) throw new Error('invalid_media_address')
  return new Promise((resolveResult, reject) => {
    let settled = false
    const req = request(url, { method: 'GET', headers: { 'Accept-Encoding': 'identity' }, servername: url.hostname,
      family: 4, autoSelectFamily: false, agent: false,
      lookup: (_hostname, _options, callback) => callback(null, addresses[0].address, 4) }, response => {
      const length = response.headers['content-length'], type = String(response.headers['content-type'] ?? '').split(';')[0].toLowerCase()
      if (response.statusCode !== 200 || !/^\d+$/.test(length ?? '') || Number(length) < 1 || Number(length) > maximum ||
          !/^(?:image\/(?:png|jpeg|webp)|video\/(?:mp4|webm|quicktime)|audio\/(?:mpeg|wav|ogg|flac)|application\/octet-stream)$/.test(type) ||
          ![undefined, 'identity'].includes(response.headers['content-encoding'])) {
        response.destroy(); if (!settled) { settled = true; reject(new Error('invalid_media_response')) }; return
      }
      let bytes = 0
      const bound = new Transform({ transform(chunk, _encoding, done) {
        bytes += chunk.length
        done(bytes > Number(length) ? new Error('invalid_media_response') : null, chunk)
      }, flush(done) { done(bytes === Number(length) ? null : new Error('invalid_media_response')) } })
      response.on('error', error => bound.destroy(error)); response.pipe(bound)
      bound.once('close', () => { response.destroy(); deadline.removeEventListener('abort', abort) })
      settled = true; resolveResult({ stream: bound, length: Number(length), contentType: type })
    })
    const abort = () => { req.destroy(); if (!settled) { settled = true; reject(new Error('media_unavailable')) } }
    req.on('error', () => { if (!settled) { settled = true; deadline.removeEventListener('abort', abort); reject(new Error('media_unavailable')) } })
    if (deadline.aborted) abort()
    else { deadline.addEventListener('abort', abort, { once: true }); req.end() }
  })
}
