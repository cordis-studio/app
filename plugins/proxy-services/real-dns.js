import { lstat } from 'node:fs/promises'
import { request } from 'node:http'
import { isIP } from 'node:net'
import { isAbsolute } from 'node:path'

const maxResponse = 64 * 1024

// The socket is trusted host startup configuration, never supplied by a page.
// This works with a local Mihomo DNS API on Linux as well as macOS.
export async function queryRealDns(socketPath, hostname, signal, token = '', { complete = false, statSocket = lstat } = {}) {
  if (typeof socketPath !== 'string' || !isAbsolute(socketPath) || socketPath.length > 1000 ||
      typeof hostname !== 'string' || hostname.length > 253 || typeof token !== 'string' || token.length > 4096) throw new Error('invalid')
  signal.throwIfAborted()
  if (!(await statSocket(socketPath)).isSocket()) throw new Error('unavailable')
  signal.throwIfAborted()
  const query = type => {
    let closed
    const result = new Promise((resolve, reject) => {
      const path = '/dns/query?' + new URLSearchParams({ name: hostname, type })
      const outgoing = request({ socketPath, path, method: 'GET', agent: false, signal,
        headers: { Accept: 'application/json', ...(complete && { Connection: 'close' }),
          ...(token && { Authorization: 'Bearer ' + token }) } }, response => {
        if (response.statusCode !== 200) {
          if (complete) outgoing.destroy()
          else response.resume()
          reject(new Error('unavailable'))
          return
        }
        const chunks = []
        let bytes = 0
        response.on('data', chunk => {
          bytes += chunk.length
          if (bytes > maxResponse) outgoing.destroy()
          else chunks.push(chunk)
        })
        response.on('error', reject)
        response.on('end', () => {
          try {
            const data = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            if (complete && (bytes > maxResponse || data.Status !== 0 ||
                (data.Answer !== undefined && !Array.isArray(data.Answer)))) throw new Error('invalid')
            if (data.Status !== 0 || !Array.isArray(data.Answer)) return resolve([])
            resolve(data.Answer.flatMap(answer => {
              const family = isIP(answer?.data)
              if (answer?.type === 1 && family === 4 || answer?.type === 28 && family === 6) {
                return [{ address: answer.data, family }]
              }
              if (complete && (answer?.type === 1 || answer?.type === 28)) throw new Error('invalid')
              return []
            }))
          } catch { reject(new Error('invalid')) }
        })
      })
      outgoing.on('error', reject)
      if (complete) {
        // With Connection: close and no agent pooling, this event follows
        // the actual local socket closure, including after HTTP rejection.
        closed = new Promise(resolveClose => outgoing.once('close', () => {
          reject(new Error('unavailable'))
          resolveClose()
        }))
      }
      outgoing.end()
    })
    return complete ? result.finally(() => closed) : result
  }
  const replies = await Promise.allSettled([query('A'), query('AAAA')])
  if (complete && replies.some(reply => reply.status === 'rejected')) throw new Error('unavailable')
  const answers = replies.flatMap(reply => reply.status === 'fulfilled' ? reply.value : [])
  if (!answers.length) throw new Error('unavailable')
  return answers
}
