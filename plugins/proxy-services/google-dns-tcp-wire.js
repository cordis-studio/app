import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import { connect, createServer, isIP } from 'node:net'

const loopback = '127.0.0.1'
const maxLocalFrame = 512
const maxUpstreamFrame = 8192
const maxRecords = 128
const maxConnections = 2
const hosts = new Set(['oauth2.googleapis.com', 'www.googleapis.com'])
const invalid = () => Object.assign(new Error('explicit_google_dns_wire_invalid'), { code: 'explicit_google_dns_wire_invalid' })

function readName(packet, start, names, allowCompression) {
  let offset = start
  const labels = [], starts = []
  for (;;) {
    if (offset >= packet.length || labels.length >= 128) throw invalid()
    const size = packet[offset]
    if (size === 0) {
      names.set(offset, [])
      offset++
      break
    }
    if ((size & 0xc0) === 0xc0) {
      if (!allowCompression || offset + 1 >= packet.length) throw invalid()
      const target = (size & 0x3f) * 256 + packet[offset + 1]
      const suffix = names.get(target)
      // The compression target must be a label boundary established by a
      // preceding parsed DNS name, including names inside NS/CNAME/SOA RDATA.
      if (!suffix || target >= offset) throw invalid()
      names.set(offset, suffix)
      labels.push(...suffix)
      offset += 2
      break
    }
    if (size > 63 || offset + size + 1 >= packet.length) throw invalid()
    const label = packet.toString('latin1', offset + 1, offset + 1 + size)
    if (!/^[A-Za-z0-9-]{1,63}$/.test(label)) throw invalid()
    starts.push(offset)
    labels.push(label.toLowerCase())
    offset += size + 1
  }
  if (labels.reduce((total, label) => total + 1 + label.length, 1) > 255) throw invalid()
  for (const [index, position] of starts.entries()) names.set(position, labels.slice(index))
  return { end: offset, host: labels.join('.') }
}

function question(packet, host, names = new Map()) {
  if (packet.length < 17 || packet.readUInt16BE(4) !== 1) throw invalid()
  const decoded = readName(packet, 12, names, false)
  if (decoded.host !== host || decoded.end + 4 > packet.length) throw invalid()
  const type = packet.readUInt16BE(decoded.end)
  if (![1, 28].includes(type) || packet.readUInt16BE(decoded.end + 2) !== 1) throw invalid()
  return { id: packet.readUInt16BE(0), type, end: decoded.end + 4 }
}

function query(packet, host) {
  if (packet.length > maxLocalFrame) throw invalid()
  const record = question(packet, host)
  if (packet.readUInt16BE(2) !== 0x0100 || packet.readUInt16BE(6) !== 0 || packet.readUInt16BE(8) !== 0) throw invalid()
  const extras = packet.readUInt16BE(10)
  if (extras === 0 && packet.length === record.end) return record
  // c-ares may include a single empty EDNS0 OPT. Do not forward options.
  const offset = record.end
  if (extras !== 1 || packet.length !== offset + 11 || packet[offset] !== 0 || packet.readUInt16BE(offset + 1) !== 41 ||
      packet.readUInt32BE(offset + 5) !== 0 || packet.readUInt16BE(offset + 9) !== 0) throw invalid()
  return record
}

function resultKind(records, authorities, host, type) {
  let owner = host
  const chain = new Set()
  for (;;) {
    if (chain.has(owner)) throw invalid()
    chain.add(owner)
    const current = records.filter(record => record.owner === owner)
    if (!current.some(record => record.type === 5)) break
    if (current.length !== 1) throw invalid()
    owner = current[0].target
  }
  if (records.some(record => !chain.has(record.owner))) throw invalid()
  const addresses = records.filter(record => record.type === type).map(record => record.address)
  if (addresses.length) return { kind: 'address', addresses }
  const soa = authorities.length === 1 && authorities[0]
  if (!soa || soa.type !== 6 || owner !== soa.owner && !owner.endsWith('.' + soa.owner)) throw invalid()
  return { kind: 'nodata' }
}

function verifiedReply(packet, host, sent, allowedAddress) {
  if (packet.length > maxUpstreamFrame) throw invalid()
  const names = new Map()
  const record = question(packet, host, names)
  const flags = packet.readUInt16BE(2)
  if (record.id !== sent.id || record.type !== sent.type || (flags & 0xfbc0) !== 0x8180) throw invalid()
  const answers = packet.readUInt16BE(6), authorities = packet.readUInt16BE(8)
  const count = answers + authorities + packet.readUInt16BE(10)
  if (count > maxRecords) throw invalid()
  const answerRecords = [], authorityRecords = []
  let offset = record.end
  for (let index = 0; index < count; index++) {
    const owner = readName(packet, offset, names, true)
    offset = owner.end
    if (offset + 10 > packet.length) throw invalid()
    const type = packet.readUInt16BE(offset), rdclass = packet.readUInt16BE(offset + 2), length = packet.readUInt16BE(offset + 8)
    offset += 10
    if (!owner.host || rdclass !== 1 || offset + length > packet.length) throw invalid()
    const place = index < answers ? 'answer' : index < answers + authorities ? 'authority' : 'additional'
    if (place === 'answer' && type !== 5 && type !== sent.type ||
        place === 'authority' && type !== 2 && type !== 6 ||
        place === 'additional' && type !== 1 && type !== 28) throw invalid()
    let target, address
    if (type === 1 || type === 28) {
      if (length !== (type === 1 ? 4 : 16)) throw invalid()
      const family = type === 1 ? 4 : 6
      address = family === 4 ? packet.subarray(offset, offset + length).join('.') :
        Array.from({ length: 8 }, (_, part) => packet.readUInt16BE(offset + part * 2).toString(16)).join(':')
      if (!allowedAddress({ address, family })) {
        throw Object.assign(new Error('explicit_google_dns_answer_denied'), { code: 'explicit_google_dns_answer_denied' })
      }
    } else if (type === 6) {
      const mname = readName(packet, offset, names, true)
      const rname = readName(packet, mname.end, names, true)
      if (!mname.host || !rname.host || rname.end + 20 !== offset + length) throw invalid()
    } else {
      const domain = readName(packet, offset, names, true)
      if (!domain.host || domain.end !== offset + length) throw invalid()
      target = domain.host
    }
    if (place === 'answer') answerRecords.push({ type, owner: owner.host, target, address })
    else if (place === 'authority') authorityRecords.push({ type, owner: owner.host })
    offset += length
  }
  if (offset !== packet.length) throw invalid()
  if ((flags & 15) !== 0) return { kind: 'dns-error' }
  return resultKind(answerRecords, authorityRecords, host, sent.type)
}

function singleQuestion(packet, end, flags) {
  const out = Buffer.from(packet.subarray(0, end))
  out.writeUInt16BE(flags, 2)
  out.writeUInt16BE(0, 10)
  return out
}

function frame(packet) {
  const header = Buffer.alloc(2)
  header.writeUInt16BE(packet.length)
  return Buffer.concat([header, packet])
}

export function canonical(address) {
  return isIP(address) === 6 ? new URL(`http://[${address}]`).hostname : address
}

export function trustedResolverFamily(address) {
  const family = typeof address === 'string' && !address.includes('%') ? isIP(address) : 0
  if (!family || ['0.0.0.0', '[::]', '[::ffff:0:0]'].includes(canonical(address))) return 0
  return family
}

export async function startWireBridge({ address, port, host, signal, allowedAddress }) {
  const family = trustedResolverFamily(address)
  if (!family || !hosts.has(host) || typeof allowedAddress !== 'function' || !Number.isSafeInteger(port) || port < 1 || port > 65535) throw invalid()
  signal.throwIfAborted()
  const failure = new AbortController()
  const udp = createSocket('udp4')
  const socketClosures = new Map()
  const observed = new Map(), results = new Map()
  let localConnections = 0, udpSourcePort, closed = false, closePromise
  const fail = error => {
    if (!failure.signal.aborted && !closed) failure.abort(error?.code === 'explicit_google_dns_answer_denied' ? error : invalid())
    void close()
  }
  function track(socket) {
    const { promise, resolve } = Promise.withResolvers()
    socketClosures.set(socket, promise)
    socket.once('close', () => { socketClosures.delete(socket); resolve() })
  }

  function forward(local, sent) {
    const upstream = connect({ host: address, port, family })
    track(upstream)
    let buffered = Buffer.alloc(0), completed = false
    upstream.once('connect', () => {
      if (canonical(upstream.remoteAddress) !== canonical(address) || upstream.remotePort !== port) return fail()
      upstream.write(frame(sent.packet))
    })
    upstream.once('error', fail)
    upstream.once('close', () => { if (!completed && !closed) fail() })
    upstream.on('data', chunk => {
      try {
        if (buffered.length + chunk.length > maxUpstreamFrame + 2) throw invalid()
        buffered = Buffer.concat([buffered, chunk])
        if (buffered.length < 2) return
        const size = buffered.readUInt16BE(0)
        if (size < 17 || size > maxUpstreamFrame || buffered.length > size + 2) throw invalid()
        if (buffered.length !== size + 2) return
        results.set(sent.type, verifiedReply(buffered.subarray(2), host, sent, allowedAddress))
        completed = true
        if (!local.destroyed && !closed) local.write(buffered)
        upstream.destroy()
      } catch (error) { fail(error) }
    })
  }

  const tcp = createServer(local => {
    if (closed) { local.destroy(); return }
    track(local)
    local.on('error', fail)
    if (local.remoteAddress !== loopback || ++localConnections > maxConnections) return fail()
    let buffered = Buffer.alloc(0)
    local.on('data', chunk => {
      try {
        if (buffered.length + chunk.length > maxConnections * (maxLocalFrame + 2)) throw invalid()
        buffered = Buffer.concat([buffered, chunk])
        while (buffered.length >= 2) {
          const size = buffered.readUInt16BE(0)
          if (size < 17 || size > maxLocalFrame) throw invalid()
          if (buffered.length < size + 2) return
          const packet = buffered.subarray(2, size + 2)
          buffered = buffered.subarray(size + 2)
          const record = query(packet, host)
          const sent = observed.get(record.type)
          if (!sent || sent.used || sent.id !== record.id || !packet.subarray(12, record.end).equals(sent.packet.subarray(12))) {
            throw invalid()
          }
          sent.used = true
          forward(local, sent)
        }
      } catch { fail() }
    })
  })
  udp.on('error', fail)
  tcp.on('error', fail)
  tcp.on('listening', () => { if (closed) tcp.close() })
  udp.on('listening', () => { if (closed) { try { udp.close() } catch {} } })
  tcp.maxConnections = maxConnections
  udp.on('message', (packet, peer) => {
    if (closed) return
    try {
      const record = query(packet, host)
      if (peer.address !== loopback || udpSourcePort !== undefined && peer.port !== udpSourcePort || observed.has(record.type)) throw invalid()
      udpSourcePort ??= peer.port
      observed.set(record.type, { ...record, packet: singleQuestion(packet, record.end, 0x0100) })
      udp.send(singleQuestion(packet, record.end, 0x8380), peer.port, loopback, error => { if (error) fail() })
    } catch { fail() }
  })

  function close() {
    if (closePromise) return closePromise
    closed = true
    signal.removeEventListener('abort', close)
    const closing = []
    const socketWaits = [...socketClosures.values()]
    for (const socket of socketClosures.keys()) socket.destroy()
    // Also cancel a net.Server whose handle has not reached 'listening'.
    closing.push(new Promise(resolve => tcp.close(resolve)))
    closing.push(new Promise(resolve => { try { udp.close(resolve) } catch { resolve() } }))
    closePromise = Promise.all([...closing, ...socketWaits])
    return closePromise
  }

  signal.addEventListener('abort', close, { once: true })
  const startupSignal = AbortSignal.any([signal, failure.signal])
  try {
    tcp.listen({ port: 0, host: loopback, signal: startupSignal, exclusive: true })
    await once(tcp, 'listening', { signal: startupSignal })
    signal.throwIfAborted()
    const localPort = tcp.address().port
    udp.bind({ port: localPort, address: loopback, exclusive: true })
    await once(udp, 'listening', { signal: startupSignal })
    signal.throwIfAborted()
    failure.signal.throwIfAborted()
    return { server: `${loopback}:${localPort}`, signal: failure.signal, close,
      result(family) { return results.get(family === 4 ? 1 : 28) } }
  } catch (error) {
    await close()
    startupSignal.throwIfAborted()
    throw error
  }
}
