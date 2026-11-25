import { lookup as dnsLookup } from 'node:dns/promises'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIP } from 'node:net'
import { queryTrustedDns } from './fish-mcp-dns.js'

// Resolve once and pin the verified address to the TLS connection. A mixed
// public/private answer is rejected, rather than selecting a convenient IP.
const blocked = new BlockList()
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4], ['168.63.129.16', 32],
]) blocked.addSubnet(address, prefix, 'ipv4')
const maxAudioBytes = 32 * 1024 * 1024

function beforeAbort(producer, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => { signal.removeEventListener('abort', abort); reject(new Error('audio_unavailable')) }
    if (signal.aborted) return abort()
    signal.addEventListener('abort', abort, { once: true })
    Promise.resolve().then(producer).then(value => { signal.removeEventListener('abort', abort); resolve(value) },
      error => { signal.removeEventListener('abort', abort); reject(error) })
  })
}

export async function fetchFishAudio(rawUrl, { signal, resolve = dnsLookup, request = httpsRequest, timeoutMs = 30_000,
  socketPath = process.env.CORDISS_PROXY_DNS_SOCKET, dnsToken = process.env.CORDISS_PROXY_DNS_TOKEN ?? '', queryDns = queryTrustedDns } = {}) {
  let url
  try { url = new URL(rawUrl) } catch { throw new Error('invalid_audio_url') }
  if (typeof rawUrl !== 'string' || rawUrl.length > 4096 || /[\s\\\p{Cc}]/u.test(rawUrl) || url.protocol !== 'https:' || url.port && url.port !== '443' ||
      url.username || url.password || url.hash || isIP(url.hostname) ||
      !url.hostname.includes('.') || url.hostname.length > 253 ||
      !url.hostname.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)) ||
      /(?:^|\.)(?:localhost|local|internal|home|lan|onion|arpa)$/i.test(url.hostname)) throw new Error('invalid_audio_url')
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)].filter(Boolean))
  let addresses = await new Promise((resolveResult, reject) => {
    const abort = () => { deadline.removeEventListener('abort', abort); reject(new Error('audio_unavailable')) }
    if (deadline.aborted) return abort()
    deadline.addEventListener('abort', abort, { once: true })
    Promise.resolve().then(() => resolve(url.hostname, { all: true, family: 4, verbatim: true })).then(
      result => { deadline.removeEventListener('abort', abort); resolveResult(result) },
      () => { deadline.removeEventListener('abort', abort); resolveResult([]) },
    )
  })
  const fakeOnly = addresses?.length && addresses.every(item => item.family === 4 && /^198\.(?:18|19)\./.test(item.address))
  if (socketPath && (!addresses?.length || fakeOnly)) addresses = await beforeAbort(() => queryDns(socketPath, url.hostname, deadline, dnsToken), deadline)
  if (!Array.isArray(addresses) || !addresses.length || addresses.some(item =>
    item.family !== 4 || isIP(item.address) !== 4 || blocked.check(item.address, 'ipv4'))) throw new Error('invalid_audio_address')
  return new Promise((resolveResult, reject) => {
    let finished = false
    const done = (error, value) => {
      if (finished) return
      finished = true
      deadline.removeEventListener('abort', abort)
      if (error) reject(error)
      else resolveResult(value)
    }
    const req = request(url, {
      method: 'GET', headers: { Accept: 'audio/mpeg', 'Accept-Encoding': 'identity' }, servername: url.hostname, family: 4, autoSelectFamily: false, agent: false,
      lookup: (_hostname, _options, callback) => callback(null, addresses[0].address, 4),
    }, response => {
      if (response.statusCode !== 200 || !/^audio\/mpeg(?:;|$)/i.test(response.headers['content-type'] ?? '') ||
          ![undefined, 'identity'].includes(response.headers['content-encoding']) ||
          Number(response.headers['content-length']) > maxAudioBytes) {
        response.destroy()
        done(new Error('invalid_audio_response'))
        return
      }
      let size = 0
      const chunks = []
      response.on('data', chunk => {
        size += chunk.length
        if (size > maxAudioBytes) {
          response.destroy()
          done(new Error('audio_too_large'))
        } else chunks.push(chunk)
      })
      response.on('error', () => done(new Error('audio_unavailable')))
      response.on('end', () => {
        const audio = Buffer.concat(chunks)
        if (audio.length < 3 || !(audio.subarray(0, 3).toString() === 'ID3' ||
            audio[0] === 0xff && (audio[1] & 0xe0) === 0xe0)) return done(new Error('invalid_audio_response'))
        done(null, audio)
      })
    })
    const abort = () => { req.destroy(); done(new Error('audio_unavailable')) }
    req.on('error', () => done(new Error('audio_unavailable')))
    if (deadline.aborted) abort()
    else { deadline.addEventListener('abort', abort, { once: true }); req.end() }
  })
}
