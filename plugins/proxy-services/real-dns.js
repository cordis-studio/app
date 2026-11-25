import { lstat } from 'node:fs/promises'
import { request } from 'node:http'
import { isIP } from 'node:net'
import { isAbsolute } from 'node:path'

const maxResponse = 64 * 1024

// The socket is trusted host startup configuration, never supplied by a page.
// This works with a local Mihomo DNS API on Linux as well as macOS.
export async function queryRealDns(socketPath, hostname, signal, token = '') {
  if (typeof socketPath !== 'string' || !isAbsolute(socketPath) || socketPath.length > 1000 ||
      typeof hostname !== 'string' || hostname.length > 253 || typeof token !== 'string' || token.length > 4096) throw new Error('invalid')
  if (!(await lstat(socketPath)).isSocket()) throw new Error('unavailable')
  const query = type => new Promise((resolve, reject) => {
    const path = '/dns/query?' + new URLSearchParams({ name: hostname, type })
    const outgoing = request({ socketPath, path, method: 'GET', agent: false, signal,
      headers: { Accept: 'application/json', ...(token && { Authorization: 'Bearer ' + token }) } }, response => {
      if (response.statusCode !== 200) { response.resume(); reject(new Error('unavailable')); return }
      const chunks = []; let bytes = 0
      response.on('data', chunk => { bytes += chunk.length; if (bytes > maxResponse) outgoing.destroy(); else chunks.push(chunk) })
      response.on('error', reject)
      response.on('end', () => {
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          if (data.Status !== 0 || !Array.isArray(data.Answer)) return resolve([])
          resolve(data.Answer.flatMap(answer => {
            const family = isIP(answer?.data)
            return family && (answer.type === 1 && family === 4 || answer.type === 28 && family === 6)
              ? [{ address: answer.data, family }] : []
          }))
        } catch { reject(new Error('invalid')) }
      })
    })
    outgoing.on('error', reject)
    outgoing.end()
  })
  const replies = await Promise.allSettled([query('A'), query('AAAA')])
  const answers = replies.flatMap(reply => reply.status === 'fulfilled' ? reply.value : [])
  if (!answers.length) throw new Error('unavailable')
  return answers
}
