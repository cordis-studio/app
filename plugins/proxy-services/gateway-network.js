import { once } from 'node:events'
import { connect, isIP } from 'node:net'
import { resolvePublicAddresses } from './proxy-source.js'

export const withoutBrackets = host => host.replace(/^\[(.*)\]$/, '$1')

export async function pinnedAddress(host, signal, allowLoopback = false) {
  host = withoutBrackets(host)
  const answers = await resolvePublicAddresses(host, signal, { allowLoopback })
  signal.throwIfAborted()
  return answers.find(answer => answer.family === 4)?.address ?? answers[0].address
}

function socketAddress(ip, port) {
  let address
  let kind
  if (isIP(ip) === 4) {
    kind = 1
    address = Buffer.from(ip.split('.').map(Number))
  } else {
    kind = 4
    const [left, right] = withoutBrackets(new URL('http://[' + ip + ']').hostname).split('::')
    const before = left ? left.split(':') : []
    const after = right ? right.split(':') : []
    const blocks = right === undefined ? before : [...before, ...Array(8 - before.length - after.length).fill('0'), ...after]
    address = Buffer.alloc(16)
    blocks.forEach((block, index) => address.writeUInt16BE(Number.parseInt(block, 16), index * 2))
  }
  const destination = Buffer.concat([Buffer.from([5, 1, 0, kind]), address, Buffer.alloc(2)])
  destination.writeUInt16BE(port, destination.length - 2)
  return destination
}

async function readExactly(socket, size, signal) {
  for (;;) {
    signal.throwIfAborted()
    const bytes = socket.read(size)
    if (bytes?.length === size) return bytes
    if (socket.destroyed || socket.readableEnded) throw new Error('proxy_disconnected')
    const waiting = new AbortController()
    const waitSignal = AbortSignal.any([signal, waiting.signal])
    try {
      await Promise.race([
        once(socket, 'readable', { signal: waitSignal }),
        once(socket, 'close', { signal: waitSignal }).then(() => { throw new Error('proxy_disconnected') }),
      ])
    } finally { waiting.abort() }
  }
}

export async function dialSocks({ port, username, password, destination, signal }) {
  const socket = connect({ host: '127.0.0.1', port })
  const handshake = AbortSignal.any([signal, AbortSignal.timeout(8_000)])
  const cancel = () => socket.destroy()
  socket.on('error', cancel)
  handshake.addEventListener('abort', cancel, { once: true })
  try {
    await once(socket, 'connect', { signal: handshake })
    socket.write(Buffer.from([5, 1, 2]))
    if (!(await readExactly(socket, 2, handshake)).equals(Buffer.from([5, 2]))) throw new Error('proxy_auth')
    socket.write(Buffer.concat([
      Buffer.from([1, username.length]), Buffer.from(username),
      Buffer.from([password.length]), Buffer.from(password),
    ]))
    if (!(await readExactly(socket, 2, handshake)).equals(Buffer.from([1, 0]))) throw new Error('proxy_auth')
    socket.write(socketAddress(destination.address, destination.port))
    const reply = await readExactly(socket, 4, handshake)
    if (reply[0] !== 5 || reply[1] !== 0) throw new Error('proxy_connect')
    const length = reply[3] === 1 ? 4 : reply[3] === 4 ? 16 : reply[3] === 3 ? (await readExactly(socket, 1, handshake))[0] : 0
    if (!length) throw new Error('proxy_reply')
    await readExactly(socket, length + 2, handshake)
    return socket
  } catch (error) {
    socket.destroy()
    throw error
  } finally { handshake.removeEventListener('abort', cancel) }
}

export async function dialDirect({ address, port, signal }) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(8_000)])
  deadline.throwIfAborted()
  const socket = connect({ host: address, port })
  const cancel = () => socket.destroy()
  deadline.addEventListener('abort', cancel, { once: true })
  try {
    await once(socket, 'connect', { signal: deadline })
    deadline.throwIfAborted()
    return socket
  } catch (error) {
    socket.destroy()
    throw error
  } finally { deadline.removeEventListener('abort', cancel) }
}
