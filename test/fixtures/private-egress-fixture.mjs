import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { get } from 'node:http'
import { createServer } from 'node:https'

const proxy = new URL(process.env.HTTP_PROXY)
const tempBasic = 'Basic ' + Buffer.from(decodeURIComponent(proxy.username) + ':' + decodeURIComponent(proxy.password)).toString('base64')
const digest = text => createHash('sha256').update(text).digest('hex')
let observedAuth = '', observedHttpAuth = '', observedTarget = ''
const sockets = new Set()
const gateway = createServer({ cert: readFileSync(process.env.CORDISS_PROXY_TLS_CERT_FILE),
  key: readFileSync(process.env.CORDISS_PROXY_TLS_KEY_FILE) }, (request, response) => {
  if (request.url === '/_cordiss_internal/capabilities') {
    response.writeHead(204, { 'X-CordisS-Pinned-IP': '1', 'Content-Length': '0', Connection: 'keep-alive' }).end()
  } else if (request.url === 'http://egress.fixture.invalid/raw') {
    observedHttpAuth = digest(request.headers['proxy-authorization'] ?? '')
    response.end('through HTTP gateway')
  } else response.writeHead(500).end()
})
gateway.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)) })
gateway.on('connect', (request, socket, head) => {
  observedAuth = digest(request.headers['proxy-authorization'] ?? '')
  observedTarget = request.url
  socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
  let received = head.toString()
  const respond = () => {
    if (!received.includes('\r\n\r\n')) return
    const body = 'through synthetic gateway'
    socket.end(`HTTP/1.1 200 OK\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`)
  }
  socket.on('data', chunk => { received += chunk.toString(); respond() })
  respond()
})
const listening = await new Promise(resolve => {
  gateway.once('error', () => resolve(false))
  gateway.listen(Number(process.env.CORDISS_PROXY_BIND_PORT), '127.0.0.1', () => resolve(true))
})
const viaProxy = await fetch('http://egress.fixture.invalid/request', { signal: AbortSignal.timeout(3500) })
  .then(response => response.text()).catch(() => 'blocked')
const viaHttp = await new Promise(resolve => {
  const outgoing = get('http://egress.fixture.invalid/raw', { signal: AbortSignal.timeout(3500) }, response => {
    if (response.statusCode !== 200) { response.resume(); resolve('blocked'); return }
    let body = ''
    response.setEncoding('utf8').on('data', chunk => { body += chunk }).once('end', () => resolve(body))
  })
  outgoing.once('error', () => resolve('blocked'))
})
const local = await fetch(process.env.FIXTURE_LOCAL, { signal: AbortSignal.timeout(3500) }).then(response => response.text())
const value = {
  pid: process.pid, proxyHost: proxy.hostname, proxyPort: Number(proxy.port),
  gatewayPort: Number(process.env.CORDISS_PROXY_BIND_PORT), sameProxy: process.env.HTTP_PROXY === process.env.HTTPS_PROXY,
  environmentProxy: process.env.NODE_USE_ENV_PROXY, subscriptionMode: process.env.CORDISS_PROXY_SUBSCRIPTION_EGRESS,
  noProxy: process.env.NO_PROXY.split(','),
  lowercaseGone: !('http_proxy' in process.env) && !('https_proxy' in process.env) &&
    !('ALL_PROXY' in process.env) && !('all_proxy' in process.env) && !('no_proxy' in process.env),
  privateFileGone: !('CORDISS_INTERNAL_EGRESS_FILE' in process.env),
  temporaryCredential: digest(tempBasic) !== process.env.FIXTURE_AUTH_HASH,
  trueCredentialAtGateway: observedAuth === process.env.FIXTURE_AUTH_HASH,
  httpCredentialAtGateway: observedHttpAuth === process.env.FIXTURE_AUTH_HASH,
  observedTarget, listening, viaProxy, viaHttp, local,
}
if (gateway.listening) {
  const stopped = new Promise(resolve => gateway.close(resolve))
  for (const socket of sockets) socket.destroy()
  await stopped
}
process.stdout.write(JSON.stringify(value))
