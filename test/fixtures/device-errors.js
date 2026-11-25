import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { openIdentityStore } from '@personal-platform/identity-plugin'
import { startApplication } from '../../src/application.js'
import { administratorPermissions } from '../../src/configuration.js'

const image = 'registry.test/device-errors/fixture:1'

export async function createDeviceErrorFixture(t, { nas = true, docker = true, budget = true, vendor = true, webRoot } = {}) {
  const directory = await mkdtemp('/tmp/cordiss-device-errors-')
  const socketPath = join(directory, 'engine.sock')
  const procRoot = join(directory, 'proc')
  const poolPath = join(directory, 'pool')
  const username = 'device-error-fixture'
  const password = randomBytes(24).toString('base64url')
  const calls = []
  const state = { nasTimeout: false, engineTimeout: false, pullSpaceError: false, freeBlocks: 1000n }
  const procFiles = new Map([
    [join(procRoot, 'cpuinfo'), 'processor\t: 0\n'],
    [join(procRoot, 'uptime'), '10 5\n'],
    [join(procRoot, 'meminfo'), 'MemTotal: 1200 kB\nMemAvailable: 600 kB\n'],
    [join(procRoot, 'self', 'mountinfo'), `26 1 0:9 / ${poolPath} rw - fuse.cfs fixture rw\n`],
  ])

  const engine = createServer((request, response) => {
    calls.push(`${request.method} ${request.url}`)
    if (state.engineTimeout && request.url === '/v1.41/info') return
    if (state.pullSpaceError && request.method === 'POST' && request.url.startsWith('/v1.41/images/create?')) {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      return response.end(JSON.stringify({ errorDetail: { message: 'write /private/fixture: no space left on device' } }) + '\n')
    }
    const payload = request.url === '/v1.41/info'
      ? { ServerVersion: '20.10.17', OSType: 'linux', Architecture: 'arm64',
        Containers: 0, ContainersRunning: 0, Images: 0, DockerRootDir: directory,
        MemoryLimit: true, SwapLimit: true, CpuCfsQuota: true, PidsLimit: true }
      : request.url === '/v1.41/images/json' || request.url === '/v1.41/containers/json?all=1' ? [] : null
    response.writeHead(payload === null ? 404 : 200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify(payload ?? {}))
  })
  let application
  t.after(async () => {
    try {
      await application?.close()
    } finally {
      try {
        if (engine.listening) {
          const closed = once(engine, 'close')
          engine.close()
          engine.closeAllConnections()
          await closed
        }
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    }
  })

  if (docker) await once(engine.listen(socketPath), 'listening')
  const store = openIdentityStore({ databasePath: join(directory, 'identity', 'identity.sqlite') })
  let administrator
  try {
    administrator = await store.bootstrapAdministrator({ username, password, permissions: administratorPermissions })
  } finally {
    store.close()
  }

  const device = {
    ...(nas && { xiaomi: {
      procRoot, poolPath, statusTimeoutMs: 150,
      async readFile(path, { signal }) {
        if (state.nasTimeout) await setTimeout(500, undefined, { signal })
        assert.ok(procFiles.has(path))
        return procFiles.get(path)
      },
      statfs: async () => ({ bsize: 512n, blocks: 1000n, bfree: 500n, bavail: 400n }),
      machine: () => 'aarch64',
    } }),
    ...(docker && { docker: {
      socketPath, requestTimeoutMs: 350,
      ...(budget && { rootBudget: {
        rootPath: directory, minFreeBytes: 100, minPullFreeBytes: 200, statusTimeoutMs: 150,
        statfs: async () => ({ bsize: 1n, blocks: 1000n, bfree: state.freeBlocks, bavail: state.freeBlocks }),
      } }),
    } }),
    dockerConfig: { allowedImages: [image], ...(vendor && { vendorContainerId: 'c'.repeat(64) }) },
  }
  application = await startApplication({
    port: 0, dataDirectory: directory, device, plugins: [],
  }, webRoot ? { webRoot } : undefined)
  const origin = `http://127.0.0.1:${application.address.port}`

  async function login() {
    const response = await fetch(origin + '/v1/plugins/identity/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ username, password }),
    })
    assert.equal(response.status, 200)
    return response.headers.get('set-cookie').split(';', 1)[0]
  }

  return { origin, credentials: { username, password }, administrator, image, calls, state, login }
}
