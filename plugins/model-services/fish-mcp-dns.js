import { lstat } from 'node:fs/promises'
import { request } from 'node:http'
import { isIP } from 'node:net'
import { isAbsolute } from 'node:path'

// The socket comes from trusted host startup configuration, never from an API
// request. This uses the same Mihomo DNS endpoint as the host's proxy support.
export async function queryTrustedDns(socketPath, hostname, signal, token = '') {
  if (typeof socketPath !== 'string' || !isAbsolute(socketPath) || socketPath.length > 1000 ||
      typeof hostname !== 'string' || hostname.length > 253 || typeof token !== 'string' || token.length > 4096) throw new Error('invalid_dns_configuration')
  const info = await new Promise((resolve, reject) => {
    const abort = () => { signal.removeEventListener('abort', abort); reject(new Error('audio_unavailable')) }
    if (signal.aborted) return abort()
    signal.addEventListener('abort', abort, { once: true })
    lstat(socketPath).then(value => { signal.removeEventListener('abort', abort); resolve(value) },
      error => { signal.removeEventListener('abort', abort); reject(error) })
  })
  if (!info.isSocket()) throw new Error('invalid_dns_socket')
  return new Promise((resolve, reject) => {
    const path = '/dns/query?' + new URLSearchParams({ name: hostname, type: 'A' })
    const outgoing = request({ socketPath, path, method: 'GET', agent: false, signal,
      headers: { Accept: 'application/json', ...(token && { Authorization: 'Bearer ' + token }) } }, response => {
      if (response.statusCode !== 200) { response.resume(); reject(new Error('dns_unavailable')); return }
      const chunks = []; let size = 0
      response.on('data', chunk => {
        size += chunk.length
        if (size > 65536) outgoing.destroy(new Error('dns_response_too_large'))
        else chunks.push(chunk)
      })
      response.on('error', reject)
      response.on('end', () => {
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          if (data.Status !== 0 || !Array.isArray(data.Answer)) throw new Error('invalid_dns_response')
          resolve(data.Answer.flatMap(answer => answer?.type === 1 && isIP(answer?.data) === 4
            ? [{ address: answer.data, family: 4 }] : []))
        } catch { reject(new Error('invalid_dns_response')) }
      })
    })
    outgoing.on('error', reject)
    outgoing.end()
  })
}
