import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import test from 'node:test'
import { Context, FiberState, Service } from 'cordis'
import { mountDevice } from '../src/device.js'

const image = 'registry.test/team/fixture:stable'
const imageId = 'sha256:' + 'a'.repeat(64)
const containerId = 'b'.repeat(64)
const vendorContainerId = 'c'.repeat(64)
const infoRoute = 'GET /v1.41/info'
const imageRoute = `GET /v1.41/images/${encodeURIComponent(image)}/json`
const containersRoute = 'GET /v1.41/containers/json?all=1'
const createRoute = 'POST /v1.41/containers/create?name=fixture'
const inspectRoute = `GET /v1.41/containers/${containerId}/json`
const startRoute = `POST /v1.41/containers/${containerId}/start`

test('mountDevice verifies capacity and reads back an uncertain Engine mutation without replay', { timeout: 5000 }, async t => {
  const directory = await mkdtemp('/tmp/cordiss-composition-')
  const socketPath = join(directory, 'engine.sock')
  const dockerRoot = join(directory, 'docker-root')
  const calls = []
  let created
  let running = false
  let freeBlocks = 400n
  let dropSpaceDuringInspect = true

  function respond(response, status, payload) {
    response.writeHead(status, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify(payload))
  }

  const engine = createServer(async (request, response) => {
    const route = `${request.method} ${request.url}`
    calls.push(route)
    switch (route) {
      case infoRoute:
        return respond(response, 200, {
          DockerRootDir: dockerRoot,
          MemoryLimit: true, SwapLimit: true, CpuCfsQuota: true, PidsLimit: true,
        })
      case imageRoute:
        if (dropSpaceDuringInspect) freeBlocks = 10n
        return respond(response, 200, { Id: imageId, RepoTags: [image], Config: {} })
      case containersRoute:
        return respond(response, 200, created ? [{
          Id: containerId,
          Names: ['/fixture'],
          State: running ? 'running' : 'created',
          Image: image,
          Labels: created.Labels,
        }] : [])
      case createRoute:
        try {
          const chunks = []
          for await (const chunk of request) chunks.push(chunk)
          created = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          return respond(response, 201, { Id: containerId })
        } catch {
          response.writeHead(400).end()
          return
        }
      case inspectRoute:
        return respond(response, 200, {
          Id: containerId,
          Name: '/fixture',
          Config: { Hostname: 'fixture', Labels: created?.Labels },
          NetworkSettings: { Networks: {} },
        })
      case startRoute:
        running = true
        response.destroy()
        return
      default:
        response.writeHead(404).end()
    }
  })
  t.after(async () => {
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
  })
  await once(engine.listen(socketPath), 'listening')

  const actions = new Map()
  const tasks = new Map()
  let deviceFiber
  const context = new Context()
  t.after(() => context.fiber.dispose())
  class PlatformActions extends Service {
    constructor(ctx) {
      super(ctx, 'platformActions')
    }
    register(name, descriptor, handler) {
      this.ctx.effect(() => {
        actions.set(name, { descriptor, handler })
        return () => actions.delete(name)
      })
    }
  }
  await context.use(PlatformActions)
  class PlatformTasks extends Service {
    constructor(ctx) {
      super(ctx, 'platformTasks')
    }
    start(owner, task) {
      assert.equal(this.ctx.fiber, deviceFiber)
      assert.equal(owner, principal)
      tasks.set(task.kind, task)
      return task.kind
    }
  }
  await context.use(PlatformTasks)
  const routes = new Map()
  class PlatformRoutes extends Service {
    constructor(ctx) {
      super(ctx, 'platformRoutes')
    }
    register(path, access, handler) {
      this.ctx.effect(() => {
        routes.set(path, { access, handler })
        return () => routes.delete(path)
      })
    }
  }
  await context.use(PlatformRoutes)
  const host = {
    async mountPlugin(id, component) {
      assert.equal(id, 'device')
      const fiber = await context.use(component)
      assert.equal(fiber.state, FiberState.ACTIVE)
      deviceFiber = fiber
      return () => fiber.dispose()
    },
  }

  const principal = { id: 'fixture-admin', kind: 'user' }
  const permissions = new Set(['device:read', 'docker:read', 'docker:manage'])
  function invoke(name, input = {}) {
    const { descriptor, handler } = actions.get(name)
    assert.ok(permissions.has(descriptor.permission))
    return handler({ input, principal, reauthorize: async () => permissions.has(descriptor.permission) })
  }

  async function runTask({ taskId }) {
    const progress = []
    const result = await tasks.get(taskId).run({ reportProgress: ({ phase }) => progress.push(phase) })
    return { result, progress }
  }
  const procRoot = join(directory, 'proc')
  const poolPath = join(directory, 'pool')
  const procFiles = new Map([
    [join(procRoot, 'cpuinfo'), 'processor\t: 0\n'],
    [join(procRoot, 'uptime'), '10.50 9.25\n'],
    [join(procRoot, 'meminfo'), 'MemTotal: 1200 kB\nMemAvailable: 600 kB\n'],
    [join(procRoot, 'self', 'mountinfo'), `26 1 0:9 / ${poolPath} rw - fuse.cfs synthetic rw\n`],
  ])
  const unmount = await mountDevice(host, {
    xiaomi: {
      procRoot,
      poolPath,
      readFile: async path => procFiles.get(path),
      statfs: async () => ({ bsize: 512n, blocks: 1000n, bfree: 500n, bavail: 400n }),
      machine: () => 'aarch64',
    },
    docker: {
      socketPath,
      rootBudget: {
        rootPath: dockerRoot,
        minFreeBytes: 80_000,
        minPullFreeBytes: 300_000,
        statfs: async (path, options) => {
          assert.equal(path, dockerRoot)
          assert.deepEqual(options, { bigint: true })
          return { bsize: 4096n, blocks: 1000n, bfree: freeBlocks, bavail: freeBlocks }
        },
      },
    },
    dockerConfig: { allowedImages: [image], vendorContainerId },
  })

  const nas = await invoke('status')
  assert.equal(nas.health, 'ready')
  assert.equal(nas.architecture, 'arm64')
  assert.equal(nas.storagePools[0].capacity.availableBytes, 204_800)
  const connections = routes.get('connections')
  assert.deepEqual(connections.access, { permission: 'device:read' })
  const readConnections = (grants, kind = 'session') => connections.handler(null, {
    principal: { ...principal, permissions: grants, credential: { kind } },
  })
  assert.deepEqual(readConnections([...permissions]), { nas: true, docker: true })
  assert.deepEqual(readConnections(['device:read']), { nas: true, docker: false })
  assert.equal(readConnections([...permissions], 'api-key').status, 403)

  const declined = await invoke('create', { image, name: 'fixture' })
  assert.deepEqual(calls, [])
  await assert.rejects(runTask(declined), { code: 'task_insufficient_space', status: 507 })
  assert.deepEqual(calls, [imageRoute, containersRoute, infoRoute])
  dropSpaceDuringInspect = false
  freeBlocks = 400n
  const create = await invoke('create', { image, name: 'fixture' })
  assert.deepEqual(await runTask(create), { result: { containerId }, progress: ['validating', 'creating', 'dispatching'] })
  assert.equal(created.Image, imageId)
  assert.equal(created.HostConfig.NetworkMode, 'none')
  assert.equal(created.HostConfig.Privileged, false)

  const start = await invoke('start', { id: containerId })
  await assert.rejects(runTask(start), { code: 'task_outcome_uncertain' })
  const listed = await invoke('containers')
  assert.equal(listed.containers[0].managed, true)
  assert.equal(listed.containers[0].state, 'running')
  assert.deepEqual(calls, [
    imageRoute, containersRoute, infoRoute,
    imageRoute, containersRoute, infoRoute, createRoute,
    containersRoute, inspectRoute, infoRoute, startRoute, inspectRoute,
    containersRoute,
  ])
  await unmount()
  assert.equal(actions.size, 0)
  assert.equal(routes.size, 0)
})
