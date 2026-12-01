import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { chmod, lstat, unlink } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { HostDirectoryError, openHostDirectories } from './host-directory.js'

const maxRequestBytes = 32 * 1024
const stageLifetimeMs = 60_000
const fail = code => { throw new HostDirectoryError(code) }
const validPart = part => typeof part === 'string' && part !== '' && part !== '.' && part !== '..' &&
  !/[\/\u0000]/u.test(part) && Buffer.byteLength(part) <= 255
const validPath = path => Array.isArray(path) && path.length <= 32 && path.every(validPart)
const validId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id)

async function readJson(request) {
  const chunks = []; let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > maxRequestBytes) fail('invalid_input')
    chunks.push(chunk)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { fail('invalid_input') }
}

// This process has no network listener and only mounts the explicitly
// configured photo roots. Authorization still belongs to the main service;
// this private socket is merely the filesystem boundary.
export async function openLocalPhotoBridgeServer({ socketPath, locations }) {
  if (typeof socketPath !== 'string' || !socketPath.startsWith('/') || Buffer.byteLength(socketPath) > 100 || !Array.isArray(locations) || !locations.length ||
      locations.some(row => !validId(row.id) || typeof row.root !== 'string' || !row.root.startsWith('/')) ||
      new Set(locations.map(row => row.id)).size !== locations.length) throw new TypeError('Invalid local photo bridge configuration')
  const directories = await openHostDirectories(locations, { enableStreaming: true, sharedGroupMode: true, maxOperations: 16 })
  const ids = new Set(locations.map(row => row.id)), stages = new Map()
  if (!directories.streamCapabilities.supported) { await directories.close(); throw new Error('Streaming unavailable') }
  async function discard(token) {
    const entry = stages.get(token)
    if (!entry) return
    stages.delete(token); clearTimeout(entry.timer)
    await entry.stage.abort()
  }
  function validate(value, paths = ['path']) {
    if (!value || typeof value !== 'object' || !validId(value.location) || !ids.has(value.location) ||
        paths.some(key => !validPath(value[key]))) fail('invalid_input')
    return value
  }
  const server = createServer(async (request, response) => {
    const controller = new AbortController()
    const abort = () => { if (!response.writableEnded) controller.abort() }
    request.once('aborted', abort); response.once('close', abort)
    const json = (status, body) => {
      const bytes = Buffer.from(JSON.stringify(body))
      response.writeHead(status, { 'content-type': 'application/json', 'content-length': bytes.length, 'cache-control': 'no-store' })
      response.end(bytes)
    }
    try {
      if (request.method !== 'POST' || !['/rpc', '/download', '/upload'].includes(request.url)) fail('invalid_input')
      let value
      if (request.url === '/upload') {
        const encoded = request.headers['x-cordiss-meta']
        if (typeof encoded !== 'string' || !/^[A-Za-z0-9_-]{1,24000}$/.test(encoded)) fail('invalid_input')
        try { value = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) } catch { fail('invalid_input') }
        validate(value, ['parent'])
        if (!validPart(value.name) || !Number.isSafeInteger(value.size) || value.size < 0) fail('invalid_input')
        const stage = await directories.stageUpload(value.location, value.parent, value.name,
          { size: value.size, body: request, signal: controller.signal })
        if (controller.signal.aborted) { await stage.abort(); fail('aborted') }
        const token = randomBytes(32).toString('base64url')
        const timer = setTimeout(() => { void discard(token).catch(() => {}) }, stageLifetimeMs)
        timer.unref(); stages.set(token, { stage, timer })
        return json(200, { token })
      }
      value = await readJson(request)
      if (request.url === '/download') {
        validate(value)
        const transfer = await directories.openDownload(value.location, value.path, { signal: controller.signal })
        response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': transfer.size, 'cache-control': 'no-store' })
        try { await pipeline(transfer.stream, response); await transfer.completed } finally { await transfer.cancel() }
        return
      }
      const { operation } = value ?? {}
      let result
      if (operation === 'health') {
        result = { version: 1, locations: [...ids] }
      } else if (operation === 'commit' || operation === 'abort') {
        if (typeof value.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value.token)) fail('invalid_input')
        const entry = stages.get(value.token)
        if (!entry) fail('not_found')
        if (operation === 'abort') await discard(value.token)
        else {
          stages.delete(value.token); clearTimeout(entry.timer)
          await entry.stage.commit(async () => true)
        }
        result = null
      } else {
        if (operation === 'move') validate(value, ['from', 'parent'])
        else if (operation === 'mkdir') validate(value, ['parent'])
        else validate(value)
        if (['move', 'mkdir'].includes(operation) && !validPart(value.name)) fail('invalid_input')
        switch (operation) {
          case 'inspect': result = await directories.inspect(value.location, value.path, controller.signal); break
          case 'photoList': result = await directories.photoList(value.location, value.path, value.cursor, controller.signal); break
          case 'photoInfo': result = await directories.photoInfo(value.location, value.path, controller.signal); break
          case 'photoRead': result = (await directories.photoRead(value.location, value.path, value.fingerprint,
            value.offset, value.length, controller.signal)).toString('base64'); break
          case 'mkdir': await directories.mkdir(value.location, value.parent, value.name, controller.signal); result = null; break
          case 'move': await directories.move(value.location, value.from, value.parent, value.name, controller.signal); result = null; break
          case 'remove': await directories.remove(value.location, value.path, controller.signal); result = null; break
          default: fail('invalid_input')
        }
      }
      json(200, { result })
    } catch (error) {
      if (response.headersSent) { response.destroy(); return }
      const code = error instanceof HostDirectoryError ? error.code : 'unavailable'
      json(code === 'invalid_input' ? 400 : code === 'not_found' ? 404 : code === 'forbidden' ? 403 : code === 'conflict' ? 409 : 503, { error: code })
    }
  })
  try {
    try {
      const existing = await lstat(socketPath)
      if (!existing.isSocket() || existing.uid !== process.getuid()) throw new Error('Unsafe socket path')
      await unlink(socketPath)
    } catch (error) { if (error?.code !== 'ENOENT') throw error }
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve) })
    await chmod(socketPath, 0o600)
  } catch (error) {
    if (server.listening) await new Promise(resolve => server.close(resolve))
    await directories.close(); throw error
  }
  return { async close() {
    await Promise.allSettled([...stages.keys()].map(discard))
    await new Promise(resolve => server.close(resolve))
    await directories.close()
    await unlink(socketPath).catch(() => {})
  } }
}
