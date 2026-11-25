import assert from 'node:assert/strict'
import test from 'node:test'
import { Context, FiberState, Service } from 'cordis'
import { createDevicePlugin } from '../plugins/device/index.js'
import { DEFAULT_MANAGED_LABEL_KEY } from '../plugins/device/src/docker-policy.js'

const image = 'registry.test:5000/team/orchard:2026-11-18'
const imageId = 'sha256:' + 'a'.repeat(64)
const managedId = 'b'.repeat(64)
const vendorId = 'c'.repeat(64)
const principal = Object.freeze({ id: 'fixture-admin', kind: 'user', permissions: ['device:read', 'docker:read', 'docker:manage'] })
const reader = Object.freeze({ id: 'fixture-reader', kind: 'user', permissions: ['device:read', 'docker:read'] })
const owner = 'fixture-owner'
const labels = { [DEFAULT_MANAGED_LABEL_KEY]: owner }

async function setup(t, options = {}) {
  const context = new Context()
  const actions = new Map()
  const queued = new Map()
  const calls = []
  let live = true
  let alias
  let readonly = false
  let listedState = 'exited'
  let latest = {
    Id: managedId,
    Name: '/app',
    State: { Status: listedState },
    Config: { Labels: labels, Hostname: managedId.slice(0, 12) },
    NetworkSettings: { Networks: { isolated: { Aliases: [] } } },
  }
  class Actions extends Service {
    constructor(ctx) {
      super(ctx, 'platformActions')
    }
    register(name, descriptor, handler) {
      this.ctx.effect(() => {
        actions.set(name, { descriptor, handler })
        return () => { actions.delete(name) }
      })
    }
  }

  const liveContainers = () => [
    {
      Id: managedId, Names: ['/app'], State: listedState, Image: image, Labels: labels,
      NetworkSettings: { Networks: { isolated: { Aliases: alias ? [alias] : [] } } },
    },
    {
      Id: vendorId, Names: ['/vendor-renamed'], State: 'running', Image: 'vendor:system', Labels: labels,
      NetworkSettings: { Networks: { isolated: { Aliases: [] } } },
    },
  ]

  const fakeEngine = {
    async info() {
      calls.push('info')
      return { ServerVersion: '20.10.17', OSType: 'linux', Architecture: 'aarch64', Containers: 2,
        ContainersRunning: 1, Images: 1, DockerRootDir: '/fixture/sensitive', ID: 'fixture-system-id' }
    },
    async images() {
      calls.push('images')
      return [{ Id: imageId, RepoTags: [image], RepoDigests: [], Size: 4096, Created: 1, Labels: { private: 'fixture' } }]
    },
    async containers() {
      calls.push('containers')
      return liveContainers()
    },
    async inspectContainer(id) {
      calls.push(['inspect-container', id])
      return latest
    },
    async inspectImage(ref) {
      calls.push(['inspect-image', ref])
      return { Id: imageId, RepoTags: [image], RepoDigests: [], Config: {} }
    },
    async pullImage(ref) {
      calls.push(['pull', ref])
    },
    async createContainer(name, body) {
      calls.push(['create', name, body])
      return { Id: 'd'.repeat(64), Warnings: ['fixture_engine_detail'] }
    },
    async startContainer(id) {
      calls.push(['start', id])
    },
    async stopContainer(id) {
      calls.push(['stop', id])
    },
    async restartContainer(id) {
      calls.push(['restart', id])
    },
    async removeContainer(id) {
      calls.push(['remove', id])
    },
    ...options.engine,
  }

  const component = createDevicePlugin({
    nas: options.withoutNas ? undefined : options.nas ?? { async status() { return { model: 'RP05' } } },
    engine: options.withoutEngine ? undefined : fakeEngine,
    checkDockerHost: options.withoutHostBudget ? undefined : options.checkDockerHost ?? (async () => {}),
    standaloneDocker: options.standaloneDocker,
    dockerConfig: {
      allowedImages: [image],
      managedLabelValue: owner,
      vendorContainerId: options.withoutVendorId ? undefined : vendorId,
    },
    tasks: options.tasks === null ? {} : {
      async start(owner, { kind, run }) {
        const id = `fixture-task-${queued.size + 1}`
        queued.set(id, { owner, kind, run })
        return id
      },
    },
  })
  t.after(() => context.fiber.dispose())
  await context.use(Actions)
  const fixture = context.use(component)
  await fixture
  assert.equal(fixture.state, FiberState.ACTIVE)
  return {
    actions,
    calls,
    queued,
    unmount: () => fixture.dispose(),
    async invoke(action, input, who = principal, { withReauthorization = true, signal } = {}) {
      const { descriptor, handler } = actions.get(action)
      if (!who?.permissions.includes(descriptor.permission)) throw new Error('fixture denied')
      return handler({
        input,
        principal: who,
        signal,
        reauthorize: withReauthorization ? async () => live && !readonly : undefined,
      })
    },
    async run(taskId, signal) {
      const progress = []
      const result = await queued.get(taskId).run({
        signal, reportProgress: update => progress.push(update),
      })
      return { progress, result }
    },
    revoke() { live = false },
    downgrade() { readonly = true },
    setListAlias(value) { alias = value },
    setInspection(value) { latest = value },
    setStates(listed, inspected = listed) {
      listedState = listed
      latest = { ...latest, State: { ...latest.State, Status: inspected } }
    },
  }
}

test('Cordis registers protected actions and disposes them with the plugin fiber', async t => {
  const f = await setup(t)
  assert.deepEqual([...f.actions.keys()], [
    'status', 'docker-status', 'images', 'image-detail', 'containers', 'volumes', 'networks', 'container-detail', 'container-stats', 'container-logs', 'pull', 'create',
    'start', 'stop', 'restart', 'remove', 'remove-image',
  ])
  for (const [name, { descriptor }] of f.actions) {
    assert.ok(descriptor.permission)
    assert.equal(descriptor.inputSchema.additionalProperties, false)
    if (['pull', 'create', 'start', 'stop', 'restart', 'remove', 'remove-image'].includes(name)) {
      assert.equal(descriptor.permission, 'docker:manage')
      assert.equal(descriptor.readOnly, false)
      assert.equal(descriptor.exposeToAi, false)
    }
  }
  const logSpec = f.actions.get('container-logs').descriptor
  assert.equal(logSpec.permission, 'docker:manage')
  assert.equal(logSpec.readOnly, true)
  assert.equal(logSpec.exposeToAi, false)
  await assert.rejects(f.invoke('container-logs', { id: managedId }, reader), /fixture denied/)
  await assert.rejects(f.invoke('pull', { image }, reader), /fixture denied/)
  assert.deepEqual(f.calls, [])
  await f.unmount()
  assert.equal(f.actions.size, 0)
})

test('read actions expose only resource data and preserve vendor protection after a rename', async t => {
  const f = await setup(t)
  assert.deepEqual(await f.invoke('status', {}, reader), { model: 'RP05' })
  const status = await f.invoke('docker-status', {}, reader)
  assert.deepEqual(status.allowedImages, [image])
  assert.equal(status.engine.engineVersion, '20.10.17')
  assert.doesNotMatch(JSON.stringify(status), /DockerRoot|fixture\/sensitive|fixture-system-id/)
  const { images } = await f.invoke('images', {}, reader)
  assert.deepEqual(images[0].tags, [image])
  assert.doesNotMatch(JSON.stringify(images), /private/)
  const { containers } = await f.invoke('containers', {}, reader)
  assert.deepEqual(containers.map(({ id, protected: reserved }) => [id, reserved]), [
    [managedId, false], [vendorId, true],
  ])
})

test('Docker infrastructure reads project confirmed links without exposing driver configuration or host paths', async t => {
  const networkId = 'e'.repeat(64)
  const seen = []
  let unknown = false
  let rejected = false
  const f = await setup(t, { engine: {
    async volumes(signal, options) {
      seen.push(['volumes', signal, options])
      return { Volumes: [
        { Name: 'fixture-data', Driver: 'local', Scope: 'local', CreatedAt: '2026-01-02T03:04:05Z',
          Mountpoint: '/private/host', Labels: { value: 'fixture-secret' }, Options: { password: 'fixture-secret' } },
        { Name: 'empty', Driver: 'local', Scope: 'local' },
      ] }
    },
    async networks(signal, options) {
      seen.push(['networks', signal, options])
      return [{ Id: networkId, Name: 'fixture-net', Created: '2026-01-02T03:04:05Z',
        Driver: 'bridge', Scope: 'local', Internal: false, EnableIPv6: true,
        Options: { credential: 'fixture-secret' }, IPAM: { Config: [{ Gateway: '192.0.2.1' }] } }]
    },
    async containers() {
      if (rejected) throw new Error('Fixture container lookup failed')
      return [{ Id: managedId, Names: ['/app'], State: 'exited',
        Mounts: [
          { Type: 'volume', Name: 'fixture-data', Source: '/private/host', Destination: '/inside' },
          { Type: 'volume', Name: 'fixture-data', Source: '/private/host', Destination: '/other' },
          { Type: 'bind', Source: '/private/second-host' },
          ...(unknown ? [{ Type: 'volume' }] : []),
        ],
        NetworkSettings: { Networks: { fixture: { NetworkID: networkId, IPAddress: '192.0.2.2' } } },
      }]
    },
  } })
  const signal = new AbortController().signal
  for (const type of ['volumes', 'networks']) {
    const { descriptor } = f.actions.get(type)
    assert.equal(descriptor.permission, 'docker:read')
    assert.equal(descriptor.readOnly, true)
    assert.equal(descriptor.exposeToAi, false)
    await assert.rejects(f.invoke(type, {}, { ...reader, permissions: ['device:read'] }), /fixture denied/)
    await assert.rejects(f.invoke(type, { unexpected: true }, reader), { code: 'invalid_input' })
  }
  const volumes = await f.invoke('volumes', {}, reader, { signal })
  const networks = await f.invoke('networks', {}, reader, { signal })
  assert.equal(volumes.usageComplete, true)
  assert.equal(volumes.partial, false)
  assert.equal(volumes.volumes[0].name, 'empty')
  assert.equal(volumes.volumes[0].containerCount, 0)
  assert.deepEqual(volumes.volumes[1], {
    id: 'fixture-data', name: 'fixture-data', driver: 'local', scope: 'local', createdAt: '2026-01-02T03:04:05.000Z',
    containerCount: 1, containers: [{ id: managedId, name: 'app', state: 'exited' }],
  })
  assert.deepEqual(networks.networks[0], {
    id: networkId, name: 'fixture-net', driver: 'bridge', scope: 'local', createdAt: '2026-01-02T03:04:05.000Z',
    containerCount: 1, containers: [{ id: managedId, name: 'app', state: 'exited' }], internal: false, ipv6: true,
  })
  assert.doesNotMatch(JSON.stringify({ volumes, networks }), /private\/host|fixture-secret|192\.0\.2|inside/)
  assert.deepEqual(seen.map(([type, forwarded, options]) => [type, Boolean(forwarded), options]), [
    ['volumes', true, { fresh: true }], ['networks', true, { fresh: true }],
  ])

  unknown = true
  const partial = await f.invoke('volumes', {}, reader)
  assert.equal(partial.usageComplete, false)
  assert.equal(partial.volumes[1].containerCount, 1)
  rejected = true
  const usableInventory = await f.invoke('networks', {}, reader)
  assert.equal(usableInventory.usageComplete, false)
  assert.equal(usableInventory.networks.length, 1)
})

test('image cleanup rechecks stopped consumers, tags, and complete usage before removing the immutable ID', async t => {
  let tags = [image]
  let consumerImageId
  let removed = false
  const removeCalls = []
  const f = await setup(t, {
    standaloneDocker: true, withoutNas: true, withoutVendorId: true,
    engine: {
      async containers() {
        return [{ Id: managedId, Names: ['/app'], State: 'exited', Image: image, ImageID: consumerImageId,
          Labels: labels, NetworkSettings: { Networks: {} } }]
      },
      async inspectImage() {
        if (removed) throw Object.assign(new Error('missing fixture image'), { code: 'engine_resource_not_found' })
        return { Id: imageId, RepoTags: tags, RepoDigests: null, Os: 'linux', Architecture: 'arm64',
          Config: { Env: ['PRIVATE=fixture-secret'] } }
      },
      async removeImage(id) {
        removeCalls.push(id)
        removed = true
      },
    },
  })
  const detail = async () => (await f.invoke('image-detail', { id: imageId }, reader)).image
  const submit = () => f.invoke('remove-image', { id: imageId })
  consumerImageId = imageId
  const used = await detail()
  assert.deepEqual(used.containers, [{ id: managedId, name: 'app', state: 'exited' }])
  assert.equal(used.os, 'linux')
  assert.equal(used.usageComplete, true)
  assert.doesNotMatch(JSON.stringify(used), /fixture-secret/)
  assert.equal(used.removeBlocked, 'image_in_use')
  await assert.rejects(submit(), { code: 'image_in_use', status: 409 })
  assert.equal(f.queued.size, 0)
  await assert.rejects(f.invoke('remove-image', { id: imageId }, reader), /fixture denied/)
  await assert.rejects(f.invoke('image-detail', { id: image }, reader), { code: 'invalid_input' })

  consumerImageId = undefined
  assert.equal((await detail()).removeBlocked, 'image_usage_unavailable')
  assert.equal((await detail()).usageComplete, false)
  consumerImageId = 'sha256:' + 'e'.repeat(64)
  tags = [image, 'example:latest']
  assert.equal((await detail()).removeBlocked, 'image_multiple_tags')
  tags = ['example:latest']
  assert.equal((await detail()).removeBlocked, 'image_not_approved')
  tags = [image]
  assert.equal((await detail()).canRemove, true)

  const pending = await submit()
  consumerImageId = imageId
  await assert.rejects(f.run(pending.taskId), { code: 'image_in_use', status: 409 })
  assert.deepEqual(removeCalls, [])
  consumerImageId = 'sha256:' + 'e'.repeat(64)
  const eligible = await submit()
  assert.deepEqual((await f.run(eligible.taskId)).result, { imageId })
  assert.deepEqual(removeCalls, [imageId])
})

test('a vendor-protected engine reports image details with cleanup disabled', async t => {
  const f = await setup(t)
  assert.equal((await f.invoke('image-detail', { id: imageId }, reader)).image.removeBlocked, 'image_cleanup_disabled')
  await assert.rejects(f.invoke('remove-image', { id: imageId }), { code: 'image_cleanup_disabled', status: 403 })
  assert.equal(f.queued.size, 0)
})

test('authorized hardware reads explicitly report missing drivers', async t => {
  const withoutNas = await setup(t, { withoutNas: true })
  const withoutEngine = await setup(t, { withoutEngine: true })
  await assert.rejects(withoutNas.invoke('status', {}, reader), { code: 'nas_not_configured', status: 503 })
  assert.equal((await withoutNas.invoke('docker-status', {}, reader)).engine.status, 'ok')

  assert.deepEqual(await withoutEngine.invoke('status', {}, reader), { model: 'RP05' })
  for (const name of ['docker-status', 'images', 'containers']) {
    await assert.rejects(withoutEngine.invoke(name, {}, reader), { code: 'docker_not_configured', status: 503 })
  }
  await assert.rejects(withoutEngine.invoke('pull', { image }), { code: 'docker_not_configured', status: 503 })
  assert.equal(withoutEngine.queued.size, 0)
})

test('container details project safe metadata and reject an Engine ID mismatch', async t => {
  const f = await setup(t)
  const inspection = {
    Id: managedId, Name: '/app', Created: '2026-11-18T09:10:11.999999999Z', RestartCount: 2,
    State: { Status: 'running', StartedAt: '2026-11-18T09:12:13Z', FinishedAt: '0001-01-01T00:00:00Z',
      Health: { Status: 'healthy', Log: ['private-health'] } },
    Config: { Hostname: 'app', Labels: labels, Env: ['TEST_SECRET=private-env'] },
    HostConfig: { NetworkMode: 'none', Binds: ['/private-mount:/tmp'] }, NetworkSettings: { Networks: {} },
  }
  f.setInspection(inspection)
  const result = await f.invoke('container-detail', { id: managedId }, reader)
  assert.deepEqual(result, { container: {
    id: managedId, name: 'app', image, state: 'running',
    createdAt: '2026-11-18T09:10:11.999Z', startedAt: '2026-11-18T09:12:13.000Z', finishedAt: null,
    exitCode: null, health: 'healthy', restartCount: 2, networkMode: 'none', managed: true, protected: false,
  } })
  f.setInspection({ ...inspection, Id: vendorId })
  await assert.rejects(f.invoke('container-detail', { id: managedId }, reader), { code: 'invalid_engine_response', status: 502 })
})

test('container stats require a visible running container and an exact ID', async t => {
  const snapshots = []
  const f = await setup(t, { engine: { async containerStats(id) {
    snapshots.push(id)
    return { id, memory_stats: { usage: 200, limit: 400 }, pids_stats: { current: 1 } }
  } } })
  const spec = f.actions.get('container-stats').descriptor
  assert.equal(spec.permission, 'docker:read')
  assert.equal(spec.readOnly, true)
  assert.equal(spec.exposeToAi, false)
  await assert.rejects(f.invoke('container-stats', { id: managedId.slice(0, 12) }, reader), { code: 'invalid_input' })
  await assert.rejects(f.invoke('container-stats', { id: 'e'.repeat(64) }, reader), { code: 'engine_resource_not_found' })
  await assert.rejects(f.invoke('container-stats', { id: managedId }, reader), { code: 'docker_container_not_running' })
  assert.deepEqual(snapshots, [])
  f.setStates('running')
  const { stats } = await f.invoke('container-stats', { id: managedId }, reader)
  assert.equal(stats.cpuPercent, null)
  assert.equal(stats.memoryBytes, 200)
  assert.equal(stats.memoryLimitBytes, 400)
  assert.equal(stats.pids, 1)
  assert.deepEqual(snapshots, [managedId])
})

test('container logs remain private to authorized administrators of managed containers', async t => {
  const requests = []
  let revokeOnRead = false
  const f = await setup(t, { engine: { async containerLogs(id, { tail, tty }) {
    requests.push({ id, tail, tty })
    if (revokeOnRead) f.revoke()
    return { text: 'managed stdout', truncated: false }
  } } })
  const metadata = f.actions.get('container-logs').descriptor
  assert.equal(metadata.permission, 'docker:manage')
  assert.equal(metadata.readOnly, true)
  assert.equal(metadata.exposeToAi, false)
  await assert.rejects(f.invoke('container-logs', { id: managedId }, reader), /fixture denied/)
  await assert.rejects(f.invoke('container-logs', { id: vendorId }), { code: 'protected_container', status: 403 })
  await assert.rejects(f.invoke('container-logs', { id: managedId, tail: 501 }), { code: 'invalid_input', status: 400 })
  f.setInspection({ Id: managedId, Name: '/app', Config: { Hostname: 'app', Labels: {} }, NetworkSettings: { Networks: {} } })
  await assert.rejects(f.invoke('container-logs', { id: managedId }), { code: 'unmanaged_container', status: 403 })
  assert.deepEqual(requests, [])
  f.setInspection({ Id: managedId, Name: '/app', Config: { Hostname: 'app', Labels: labels, Tty: true },
    NetworkSettings: { Networks: {} } })
  assert.deepEqual(await f.invoke('container-logs', { id: managedId }), { text: 'managed stdout', truncated: false })
  assert.deepEqual(requests, [{ id: managedId, tail: 200, tty: true }])
  revokeOnRead = true
  await assert.rejects(f.invoke('container-logs', { id: managedId, tail: 1 }), { code: 'forbidden', status: 403 })
  assert.equal(f.queued.size, 0)
})

test('canceling the host action reaches in-flight device and Engine reads', async t => {
  const observed = []
  function observe(signal) {
    observed.push(signal)
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  }
  const f = await setup(t, { nas: { status: observe }, engine: { info: observe } })
  const controller = new AbortController()
  const nas = f.invoke('status', {}, reader, { signal: controller.signal })
  const docker = f.invoke('docker-status', {}, reader, { signal: controller.signal })
  assert.equal(observed.length, 2)

  controller.abort()
  await assert.rejects(nas, { name: 'AbortError' })
  await assert.rejects(docker, { name: 'AbortError' })
  assert.ok(observed.every(signal => signal.aborted))
})

test('write admission requires a configured vendor ID and a budget for space-consuming operations', async t => {
  const noVendor = await setup(t, { withoutVendorId: true })
  await noVendor.invoke('containers', {}, reader)
  const noVendorStatus = await noVendor.invoke('docker-status', {}, reader)
  assert.equal(noVendorStatus.managementAvailable, false)
  assert.equal(noVendorStatus.stopAvailable, false)
  await assert.rejects(noVendor.invoke('stop', { id: managedId }), { code: 'docker_vendor_identity_unconfigured', status: 503 })
  await assert.rejects(noVendor.invoke('pull', { image }), { code: 'docker_vendor_identity_unconfigured' })
  assert.equal(noVendor.queued.size, 0)

  const noBudget = await setup(t, { withoutHostBudget: true })
  const noBudgetStatus = await noBudget.invoke('docker-status', {}, reader)
  assert.equal(noBudgetStatus.managementAvailable, false)
  assert.equal(noBudgetStatus.stopAvailable, true)
  await assert.rejects(noBudget.invoke('pull', { image }), { code: 'docker_host_not_configured', status: 503 })
  await assert.rejects(noBudget.invoke('start', { id: managedId }), { code: 'docker_host_not_configured' })
  await assert.rejects(noBudget.invoke('create', { image, name: 'orchard' }), { code: 'docker_host_not_configured' })
  assert.equal(noBudget.queued.size, 0)
  const { taskId } = await noBudget.invoke('stop', { id: managedId })
  assert.deepEqual((await noBudget.run(taskId)).result, { containerId: managedId })
})

test('standalone Docker accepts managed operations without a vendor ID and keeps policy checks', async t => {
  const checks = []
  const f = await setup(t, {
    withoutNas: true, withoutVendorId: true, standaloneDocker: true,
    checkDockerHost: async operation => checks.push(operation),
  })
  const status = await f.invoke('docker-status', {}, reader)
  assert.equal(status.managementAvailable, true)
  assert.equal(status.stopAvailable, true)

  for (const [action, input] of Object.entries({
    pull: { image }, create: { image, name: 'orchard' },
    start: { id: managedId }, stop: { id: managedId },
  })) {
    const { taskId } = await f.invoke(action, input)
    await f.run(taskId)
  }
  assert.deepEqual(checks, ['pull', 'create', 'start'])
  await assert.rejects(f.invoke('pull', { image: 'alpine:latest' }), { code: 'image_not_allowed' })
  await assert.rejects(f.invoke('create', { image, name: 'miot_central' }), { code: 'protected_container' })
  f.setInspection({
    Id: managedId, Name: '/app', Config: { Labels: null, Hostname: managedId.slice(0, 12) },
    NetworkSettings: { Networks: {} },
  })
  const { taskId } = await f.invoke('stop', { id: managedId })
  await assert.rejects(f.run(taskId), { code: 'unmanaged_container' })
})

test('unavailable authorization or tasks fail closed and API input stays narrow', async t => {
  const f = await setup(t)
  const disabled = await setup(t, { tasks: null })
  await assert.rejects(disabled.invoke('pull', { image }), { code: 'docker_mutation_unavailable' })
  await assert.rejects(f.invoke('pull', { image }, principal, { withReauthorization: false }), { code: 'docker_mutation_unavailable' })
  await assert.rejects(f.invoke('create', { image, name: 'app', HostConfig: { Privileged: true } }), { code: 'invalid_input' })
  await assert.rejects(f.invoke('stop', { id: managedId.slice(0, 12) }), { code: 'invalid_input' })
  await assert.rejects(f.invoke('pull', { image: 'registry.test:5000/team/orchard:other' }), { code: 'image_not_allowed' })
  assert.equal(f.queued.size, 0)
  assert.deepEqual(f.calls, [])
  assert.deepEqual(disabled.calls, [])
})

test('a changed permission or canceled task never issues an Engine read or write', async t => {
  const f = await setup(t)
  const { taskId } = await f.invoke('start', { id: managedId })
  const canceled = await f.invoke('pull', { image })
  assert.equal(f.queued.get(taskId).owner, principal)
  assert.equal(f.queued.get(taskId).kind, 'docker.start')
  f.downgrade()
  await assert.rejects(f.run(taskId), { code: 'forbidden' })
  await assert.rejects(f.run(canceled.taskId, AbortSignal.abort()), { name: 'AbortError' })
  assert.deepEqual(f.calls, [])
})

test('protected ids, network aliases, and new inspection metadata deny before writing', async t => {
  const f = await setup(t)
  const protectedTask = await f.invoke('stop', { id: vendorId })
  await assert.rejects(f.run(protectedTask.taskId), { code: 'protected_container' })

  const aliased = await f.invoke('start', { id: managedId })
  f.setListAlias('MIOT_CENTRAL')
  await assert.rejects(f.run(aliased.taskId), { code: 'protected_container' })

  f.setListAlias(null)
  f.setInspection({
    Id: managedId, Name: '/app',
    Config: { Labels: labels, Hostname: managedId.slice(0, 12) },
    NetworkSettings: { Networks: { isolated: { Aliases: ['miot_central'] } } },
  })
  const raced = await f.invoke('start', { id: managedId })
  await assert.rejects(f.run(raced.taskId), { code: 'protected_container' })
  assert.deepEqual(f.calls, ['containers', 'containers', 'containers', ['inspect-container', managedId]])
})

test('a permission revoked during Engine inspection is checked again before mutation', async t => {
  let fixture
  fixture = await setup(t, {
    engine: {
      async inspectContainer() {
        fixture.revoke()
        return {
          Id: managedId, Name: '/app', Config: { Labels: labels, Hostname: 'app' },
          NetworkSettings: { Networks: {} },
        }
      },
    },
  })
  const { taskId } = await fixture.invoke('start', { id: managedId })
  await assert.rejects(fixture.run(taskId), { code: 'forbidden' })
  assert.deepEqual(fixture.calls, ['containers'])
})

test('Docker preflight failures become safe, actionable task errors', async t => {
  for (const [source, expected] of [
    ['docker_insufficient_space', 'task_insufficient_space'],
    ['docker_preflight_timeout', 'task_timed_out'],
    ['docker_root_mismatch', 'task_configuration_invalid'],
    ['docker_resource_limits_unavailable', 'task_limits_unavailable'],
    ['docker_host_status_unavailable', 'task_dependency_unavailable'],
  ]) {
    const fixture = await setup(t, {
      checkDockerHost: async () => { throw Object.assign(new Error('private-engine-detail'), { code: source }) },
    })
    const { taskId } = await fixture.invoke('pull', { image })
    await assert.rejects(fixture.run(taskId), { code: expected, message: expected })
    assert.deepEqual(fixture.calls, [])
  }
})

test('Docker mutations use inspected immutable ids and report task phases', async t => {
  const f = await setup(t)
  const pull = await f.invoke('pull', { image })
  const create = await f.invoke('create', { image, name: 'orchard' })
  const start = await f.invoke('start', { id: managedId })
  const stop = await f.invoke('stop', { id: managedId })
  assert.deepEqual(f.calls, [])
  assert.deepEqual(await f.run(pull.taskId), {
    progress: [{ phase: 'validating' }, { phase: 'pulling' }, { phase: 'dispatching' }, { phase: 'verifying' }],
    result: { imageId },
  })
  assert.equal((await f.run(create.taskId)).result.containerId, 'd'.repeat(64))
  assert.equal((await f.run(start.taskId)).result.containerId, managedId)
  assert.equal((await f.run(stop.taskId)).result.containerId, managedId)
  const created = f.calls.find(call => Array.isArray(call) && call[0] === 'create')
  assert.equal(created[1], 'orchard')
  assert.equal(created[2].Image, imageId)
  assert.equal(created[2].HostConfig.Privileged, false)
  assert.equal(created[2].HostConfig.NetworkMode, 'none')
  assert.deepEqual(f.calls.slice(-6), [
    'containers', ['inspect-container', managedId], ['start', managedId],
    'containers', ['inspect-container', managedId], ['stop', managedId],
  ])
})

test('uncertain dispatch is reconciled only by reads even after task cancellation', async t => {
  const controller = new AbortController()
  let writes = 0
  let observed = 0
  const f = await setup(t, {
    engine: {
      async pullImage() {
        writes += 1
        controller.abort()
        throw Object.assign(new Error('SECRET_ENGINE_DETAIL'), { code: 'engine_write_uncertain' })
      },
      async inspectImage(ref, signal) {
        assert.equal(ref, image)
        assert.equal(signal.aborted, false)
        observed += 1
        return { Id: imageId, RepoTags: [image], Config: {} }
      },
    },
  })
  const { taskId } = await f.invoke('pull', { image })
  await assert.rejects(f.run(taskId, controller.signal), {
    code: 'task_outcome_uncertain', message: 'task_outcome_uncertain',
  })
  assert.equal(writes, 1)
  assert.equal(observed, 1)
})

test('an uncertain mutation does not issue observation reads after authorization is revoked', async t => {
  let f
  f = await setup(t, {
    engine: {
      async pullImage() {
        f.revoke()
        throw Object.assign(new Error('write result unavailable'), { code: 'engine_write_uncertain' })
      },
    },
  })
  const { taskId } = await f.invoke('pull', { image })
  await assert.rejects(f.run(taskId), { code: 'task_outcome_uncertain' })
  assert.deepEqual(f.calls, [])
})

test('disposing the plugin aborts accepted tasks before they touch the Engine', async t => {
  const f = await setup(t)
  const { taskId } = await f.invoke('pull', { image })
  await f.unmount()
  await assert.rejects(f.run(taskId), { name: 'AbortError' })
  assert.deepEqual(f.calls, [])
})


test('restart and removal check both current container state sources and keep budget protections', async t => {
  const budget = []
  const f = await setup(t, { checkDockerHost: async operation => budget.push(operation) })
  async function run(action, id = managedId) {
    return f.run((await f.invoke(action, { id })).taskId)
  }

  await assert.rejects(run('restart'), { code: 'docker_container_not_running', status: 409 })
  f.setStates('running', 'exited')
  await assert.rejects(run('restart'), { code: 'docker_container_not_running', status: 409 })
  f.setStates('running')
  assert.deepEqual(await run('restart'), {
    progress: [{ phase: 'validating' }, { phase: 'restarting' }, { phase: 'dispatching' }],
    result: { containerId: managedId },
  })
  await assert.rejects(run('remove'), { code: 'docker_container_active', status: 409 })
  f.setStates('exited', 'running')
  await assert.rejects(run('remove'), { code: 'docker_container_active', status: 409 })
  await assert.rejects(run('remove', vendorId), { code: 'protected_container', status: 403 })
  f.setStates('exited')
  assert.deepEqual(await run('remove'), {
    progress: [{ phase: 'validating' }, { phase: 'removing' }, { phase: 'dispatching' }],
    result: { containerId: managedId },
  })
  assert.deepEqual(budget, ['start'])
  assert.deepEqual(f.calls.filter(call => Array.isArray(call) && ['restart', 'remove'].includes(call[0])),
    [['restart', managedId], ['remove', managedId]])

  const withoutBudget = await setup(t, { withoutHostBudget: true })
  await assert.rejects(withoutBudget.invoke('restart', { id: managedId }), { code: 'docker_host_not_configured' })
  const removal = await withoutBudget.invoke('remove', { id: managedId })
  assert.equal((await withoutBudget.run(removal.taskId)).result.containerId, managedId)
})
