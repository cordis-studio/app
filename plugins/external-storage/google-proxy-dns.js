import { lookup } from 'node:dns/promises'
import { lstat } from 'node:fs/promises'
import { request } from 'node:http'
import { isIP } from 'node:net'
import { isAbsolute } from 'node:path'
import { isPublicAddress } from '../downloads/transport.js'

const maxDnsBytes = 64 * 1024

function waitFor(pending, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason)
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    Promise.resolve(pending).then(value => { signal.removeEventListener('abort', abort); resolve(value) },
      error => { signal.removeEventListener('abort', abort); reject(error) })
  })
}

// The optional local DNS controller is trusted host configuration, never a
// request parameter. It is used only when system DNS fails or returns fake IPs.
async function queryRealDns(socketPath, hostname, signal, token) {
  if (typeof socketPath !== 'string' || !isAbsolute(socketPath) || socketPath.length > 1000 ||
      typeof token !== 'string' || token.length > 4096 || !(await lstat(socketPath)).isSocket()) throw new Error('dns_unavailable')
  const query = type => new Promise((resolve, reject) => {
    const path = '/dns/query?' + new URLSearchParams({ name: hostname, type })
    const outgoing = request({ socketPath, path, method: 'GET', agent: false, signal,
      headers: { Accept: 'application/json', ...(token && { Authorization: 'Bearer ' + token }) } }, response => {
      if (response.statusCode !== 200) { response.resume(); reject(new Error('dns_unavailable')); return }
      const chunks = []; let bytes = 0
      response.on('data', chunk => { bytes += chunk.length; if (bytes > maxDnsBytes) outgoing.destroy(); else chunks.push(chunk) })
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
        } catch { reject(new Error('dns_unavailable')) }
      })
    })
    outgoing.once('error', reject)
    outgoing.end()
  })
  const results = await Promise.allSettled([query('A'), query('AAAA')])
  signal.throwIfAborted()
  const answers = results.flatMap(item => item.status === 'fulfilled' ? item.value : [])
  if (!answers.length) throw new Error('dns_unavailable')
  return answers
}

export async function resolveGooglePublicAddresses(hostname, signal, { socketPath, token = '',
  lookupHost = (host => lookup(host, { all: true })), queryDns = queryRealDns } = {}) {
  signal.throwIfAborted()
  const valid = answers => Array.isArray(answers) && answers.length > 0 &&
    answers.every(item => item && isPublicAddress(item.address, item.family))
  let answers
  try { answers = await waitFor(lookupHost(hostname), signal) }
  catch { signal.throwIfAborted() }
  if (valid(answers)) return answers
  const fakeOnly = Array.isArray(answers) && answers.length > 0 && answers.every(item =>
    item?.family === 4 && /^198\.(?:18|19)\./.test(item.address))
  if (socketPath && (!answers?.length || fakeOnly)) {
    answers = await waitFor(queryDns(socketPath, hostname, signal, token), signal)
    if (valid(answers)) return answers
  }
  throw new Error('dns_unavailable')
}
