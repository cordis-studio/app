import { readFile } from 'node:fs/promises'
import { openLocalPhotoBridgeServer } from '../src/drivers/local-photo-bridge-server.js'

try {
  const config = JSON.parse(await readFile('/config/bridge.json', 'utf8'))
  if (!config || config.version !== 1 || !Array.isArray(config.locations) ||
      Object.keys(config).some(key => !['version', 'locations'].includes(key))) throw new Error('Invalid bridge configuration')
  const server = await openLocalPhotoBridgeServer({ socketPath: '/ipc/service.sock', locations: config.locations })
  let stopping = false
  async function stop() {
    if (stopping) return
    stopping = true
    try { await server.close() } catch { process.exitCode = 1 }
  }
  process.once('SIGINT', stop); process.once('SIGTERM', stop)
} catch {
  console.error('Local photo bridge startup failed')
  process.exitCode = 1
}
