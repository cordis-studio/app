import assert from 'node:assert/strict'
import test from 'node:test'
import { Context, FiberState, Service } from 'cordis'
import { createDeviceBrowserPlugin, createDeviceManagement, deviceManagement, deviceMessages } from '../browser.js'
import { deviceActionDescriptors } from '../src/actions.js'

const [nasPanel, dockerPanel] = deviceManagement.sections
const [poolTable] = nasPanel.tables
const [containerTable, imageTable] = dockerPanel.tables
const [pullForm, createForm] = dockerPanel.forms
const knownImage = 'registry.example.test/test/runner:1.2.3'
const oneGiB = 1024 ** 3
const firstId = 'a'.repeat(64)
const secondId = 'b'.repeat(64)

function translation(locale) {
  return {
    locale,
    t(key, values = {}) {
      assert.ok(Object.hasOwn(deviceMessages[locale], key), `Missing ${locale} device message: ${key}`)
      return deviceMessages[locale][key].replace(/\{([a-z]+)\}/gi, (_, name) => String(values[name]))
    },
    formatNumber(value, options) {
      return new Intl.NumberFormat(locale, options).format(value)
    },
  }
}

test('NAS summary and its pool share a scoped status action and display unavailable capacity', () => {
  assert.equal(nasPanel.source, 'status')
  assert.equal(poolTable.source, undefined)
  const payload = {
    model: 'RP05',
    health: 'degraded',
    architecture: 'arm64',
    cpuCores: 4,
    memory: { availableBytes: oneGiB, totalBytes: 4 * oneGiB },
    uptimeSeconds: 123,
    storagePools: [{ id: 'pool0', health: 'unmounted', filesystem: null, capacity: null }],
  }
  assert.deepEqual(nasPanel.summary(payload), [
    { label: '设备', value: 'RP05' },
    { label: '状态', value: '部分不可用' },
    { label: '处理器', value: 'arm64 · 4 核' },
    { label: '内存', value: '1 GiB 可用 / 4 GiB' },
    { label: '已运行', value: '2 分钟' },
  ])
  assert.deepEqual(poolTable.rows(payload), [{
    id: 'pool0',
    name: 'pool0',
    state: '未挂载',
    filesystem: '—',
    capacity: '—',
  }])
})

test('management forms preserve backend validation and constrain image choices to the allowed list', () => {
  assert.equal(pullForm.schema({ allowedImages: [] }), null)
  assert.equal(createForm.schema(null), null)
  const input = { allowedImages: [knownImage] }
  const pull = pullForm.schema(input)
  const create = createForm.schema(input)

  for (const schema of [pull, create]) {
    assert.equal(schema.type, 'object')
    assert.equal(schema.additionalProperties, false)
    assert.deepEqual(schema.properties.image.enum, [knownImage])
    assert.notEqual(schema.properties.image.enum, input.allowedImages)
  }

  assert.equal(create.properties.name.pattern, deviceActionDescriptors.create.inputSchema.properties.name.pattern)
  assert.deepEqual(Object.keys(create.properties).sort(), ['image', 'name'])
  assert.deepEqual(Object.keys(pull.properties), ['image'])
  assert.equal(deviceActionDescriptors.pull.inputSchema.properties.image.enum, undefined)

  const hubImage = 'docker.io/library/hello-world:latest'
  const approved = { allowedImages: [knownImage, hubImage] }
  assert.equal(createForm.schema(approved, { images: [] }), null)
  const local = { images: [{ tags: ['hello-world:latest'], digests: [] }] }
  assert.deepEqual(createForm.schema(approved, local).properties.image.enum, [hubImage])
  assert.deepEqual(pullForm.schema(approved).properties.image.enum, approved.allowedImages)
})

test('Docker management distinguishes stop-only and read-only connections', () => {
  const { canOperate, operationNotice } = dockerPanel
  const stopOnly = { managementAvailable: false, stopAvailable: true }
  for (const action of ['pull', 'create', 'start', 'restart']) assert.equal(canOperate(action, stopOnly), false)
  assert.equal(canOperate('stop', stopOnly), true)
  assert.equal(canOperate('remove', stopOnly), true)
  assert.equal(canOperate('stop', {}), true)
  assert.equal(operationNotice(stopOnly), 'Docker 磁盘空间检查尚未配置，暂时只能停止或删除受控容器。')
  assert.equal(operationNotice({ managementAvailable: false, stopAvailable: false }), '厂商容器保护尚未配置，无法管理 Docker。')
  assert.equal(operationNotice({ managementAvailable: true }), null)
})

test('the container table offers only the appropriate managed action and carries the full confirmed ID', () => {
  const [guarded, unmanaged, stopped, running, paused] = containerTable.rows({
    containers: [
      { id: firstId, names: ['miot_central'], image: knownImage, state: 'running', managed: true, protected: true },
      { id: secondId, names: ['personal'], image: knownImage, state: 'running', managed: false, protected: false },
      { id: 'c'.repeat(64), names: ['application'], image: knownImage, state: 'exited', managed: true, protected: false },
      { id: 'd'.repeat(64), names: ['worker'], image: knownImage, state: 'running', managed: true, protected: false },
      { id: 'e'.repeat(64), names: ['paused'], image: knownImage, state: 'paused', managed: true, protected: false },
    ],
  })
  assert.equal(guarded.access, '厂商保护')
  assert.equal(unmanaged.access, '只读')
  assert.deepEqual(containerTable.rowActions(guarded), [])
  assert.deepEqual(containerTable.rowActions(unmanaged), [])
  assert.deepEqual(containerTable.rowActions(paused), [])
  assert.deepEqual(containerTable.rowActions({ ...running, protected: undefined }), [])
  assert.deepEqual(containerTable.rowActions({ ...running, id: 'd'.repeat(12) }), [])
  assert.deepEqual(containerTable.rowActions(stopped), [{
    action: 'start', label: '启动', ariaLabel: '启动容器 application', input: { id: stopped.id },
  }, {
    action: 'remove', label: '删除', ariaLabel: '删除容器 application', input: { id: stopped.id },
    confirm: '删除容器 application？容器中的未持久化数据将被删除。', destructive: true,
  }])
  assert.deepEqual(containerTable.rowActions(running), [{
    action: 'stop', label: '停止', ariaLabel: '停止容器 worker', input: { id: running.id }, confirm: '停止容器 worker？',
  }, {
    action: 'restart', label: '重启', ariaLabel: '重启容器 worker', input: { id: running.id }, confirm: '重启容器 worker？',
  }])
})

test('English projects navigation, resource details, forms, task feedback and accessible actions', () => {
  assert.deepEqual(Object.keys(deviceMessages.en).sort(), Object.keys(deviceMessages['zh-CN']).sort())
  const english = createDeviceManagement(translation('en'))
  const [device, docker] = english.sections
  const [pools] = device.tables
  const [containers, images] = docker.tables
  const [pull, create] = docker.forms

  assert.equal(english.label, 'Device & Docker')
  assert.equal(english.readStatus({ model: 'RP05', health: 'ready' }), 'RP05 · Operational')
  assert.equal(device.label, 'Device status')
  assert.equal(pools.label, 'Storage pools')
  assert.deepEqual(pools.columns.map(column => column.label), ['Name', 'Status', 'File system', 'Capacity'])
  assert.deepEqual(device.summary({
    model: 'RP05', architecture: 'arm64', health: 'degraded', cpuCores: 1,
    memory: { availableBytes: 1.5 * oneGiB, totalBytes: 4 * oneGiB }, uptimeSeconds: 61,
  }), [
    { label: 'Device', value: 'RP05' },
    { label: 'Status', value: 'Partially unavailable' },
    { label: 'Processor', value: 'arm64 · 1 core' },
    { label: 'Memory', value: '1.5 GiB available / 4 GiB' },
    { label: 'Uptime', value: '1 minute' },
  ])
  assert.equal(pools.rows({ storagePools: [{ id: 'pool0', health: 'unexpected_filesystem' }] })[0].state, 'Unexpected file system')
  assert.deepEqual(docker.summary({ engine: { status: 'ok', engineVersion: '20.10.17', architecture: 'arm64' } }), [
    { label: 'Status', value: 'Operational' },
    { label: 'Version', value: '20.10.17' },
    { label: 'Architecture', value: 'arm64' },
  ])

  const work = { image: knownImage, managed: true, protected: false }
  const [running, stopped, protectedRow] = containers.rows({ containers: [
    { ...work, id: firstId, names: ['worker'], state: 'running' },
    { ...work, id: secondId, names: ['build'], state: 'exited' },
    { ...work, id: 'd'.repeat(64), names: ['miot_central'], state: 'paused', protected: true },
  ] })
  assert.equal(running.state, 'Running')
  assert.equal(running.access, 'Managed')
  assert.deepEqual(containers.rowActions(running), [{
    action: 'stop', label: 'Stop', ariaLabel: 'Stop container worker', input: { id: firstId },
    confirm: 'Stop container worker?',
  }, {
    action: 'restart', label: 'Restart', ariaLabel: 'Restart container worker', input: { id: firstId },
    confirm: 'Restart container worker?',
  }])
  assert.equal(containers.rowActions(stopped)[0].ariaLabel, 'Start container build')
  assert.equal(protectedRow.access, 'Vendor-protected')
  assert.deepEqual(containers.rowActions(protectedRow), [])

  const nextImage = 'registry.example.test/test/runner:1.2.4'
  assert.equal(images.rows({ images: [{ id: firstId, tags: [knownImage, nextImage], sizeBytes: 1 }] })[0].reference,
    `${knownImage}, ${nextImage}`)
  assert.equal(pull.label, 'Pull image')
  assert.equal(create.label, 'Create container')
  const schema = create.schema({ allowedImages: [knownImage] })
  assert.equal(schema.properties.name.title, 'Container name')
  assert.equal(schema.properties.image.title, 'Image')
  assert.deepEqual(schema.properties.image.enum, [knownImage])
  assert.equal(english.taskPhases.dispatching, 'Submitting Docker operation')
  assert.equal(english.labels.errors.task_outcome_uncertain, 'Operation outcome unconfirmed. Check the list before retrying.')
  assert.equal(english.labels.errors.nas_not_configured, 'The NAS device connection is not configured.')
  assert.equal(english.labels.errors.device_timeout, 'Reading device status timed out. Check the device connection and try again.')
  assert.equal(english.labels.errors.task_insufficient_space, 'Docker is low on disk space. Free up space and try again.')
  assert.equal(english.actionEffects, deviceManagement.actionEffects)
})

test('Docker resource projection uses image references and renders a digest when the image has no tag', () => {
  const digest = 'registry.example.test/tool@sha256:' + 'a'.repeat(64)
  assert.deepEqual(imageTable.rows({
    images: [
      { id: firstId, tags: [knownImage], digests: [digest], sizeBytes: 4 * 1024 },
      { id: secondId, tags: [], digests: [digest], sizeBytes: null },
    ],
  }), [
    { id: firstId, reference: knownImage, size: '4 KiB' },
    { id: secondId, reference: digest, size: '—' },
  ])
})

test('Docker task effects name only affected read actions and possible dispatch phases', () => {
  const effects = deviceManagement.actionEffects
  assert.deepEqual(effects.pull, {
    refresh: ['images', 'docker-status'],
    possibleDispatchPhases: ['dispatching', 'verifying'],
  })
  for (const action of ['create', 'start', 'stop', 'restart', 'remove']) {
    assert.deepEqual(effects[action], {
      refresh: ['containers', 'docker-status'],
      possibleDispatchPhases: ['dispatching'],
    })
  }
  for (const { refresh } of Object.values(effects)) {
    assert.ok(refresh.every(name => deviceActionDescriptors[name].readOnly === true))
  }
  assert.equal(deviceManagement.taskPhases.dispatching, '提交 Docker 操作')
})

test('Cordis contribution defers reads, management presentation and task tracking to shared host services', async () => {
  const React = { createElement: (component, props) => ({ component, props }) }
  const ManagementPage = () => {}
  const calls = []
  const status = { model: 'RP05', health: 'ready' }
  // The injected action client is a fixture with no HTTP transport.
  const request = (...args) => {
    calls.push(args)
    return Promise.resolve(status)
  }
  const watchTask = () => {}
  const base = { React, ManagementPage, request }
  assert.throws(() => createDeviceBrowserPlugin({ ...base, canManage: true }), TypeError)
  assert.throws(() => createDeviceBrowserPlugin({ React, request }), TypeError)

  const mount = options => {
    const plugin = createDeviceBrowserPlugin({ ...base, ...options })
    assert.deepEqual(plugin.inject, ['platformDashboard'])
    let registration
    plugin.apply({ platformDashboard: { register: value => { registration = value } } })
    return registration
  }
  const readOnly = mount()
  assert.equal(Object.hasOwn(readOnly, 'endpoint'), false)
  assert.deepEqual(calls, [])
  const { signal } = new AbortController()
  assert.equal(await readOnly.load({ signal }), status)
  assert.deepEqual(calls, [['status', {}, { signal }]])
  assert.deepEqual(readOnly.label, { key: 'module.title', fallback: '设备与 Docker' })
  assert.equal(readOnly.sidebar, true)
  assert.equal(readOnly.read({ model: 'RP05', health: 'ready' }), 'RP05 · 正常')
  assert.throws(() => readOnly.read({ model: 'RP05', health: 'unknown' }), TypeError)
  assert.equal(readOnly.page().props.canManage, false)

  const writable = mount({ canManage: () => true, watchTask }).page()
  assert.equal(writable.component, ManagementPage)
  assert.equal(writable.props.request, request)
  assert.equal(writable.props.watchTask, watchTask)
  assert.equal(writable.props.canManage, true)
  assert.equal(writable.props.taskPhases.verifying, '验证镜像')
  assert.equal(writable.props.sections, deviceManagement.sections)
  assert.equal(writable.props.actionEffects, deviceManagement.actionEffects)
  assert.equal(writable.props.labels.errors.task_outcome_uncertain, '操作结果待核对，请先查看列表中是否已生效。')
})

test('device page updates through the host translation hook without replacing its scoped action client', () => {
  let activeLocale = 'zh-CN'
  let entry
  const request = () => {}
  const plugin = createDeviceBrowserPlugin({
    React: {
      createElement: (_component, props) => props,
      useMemo: make => make(),
    },
    ManagementPage() {},
    request,
    useTranslation: () => translation(activeLocale),
  })
  plugin.apply({ platformDashboard: { register: value => { entry = value } } })
  assert.equal(plugin.messages, deviceMessages)
  assert.equal(entry.label.key, 'module.title')
  assert.equal(entry.page().label, '设备与 Docker')
  activeLocale = 'en'
  const page = entry.page()
  assert.equal(page.label, 'Device & Docker')
  assert.equal(page.request, request)
  assert.equal(entry.read({ model: 'RP05', health: 'ready' }, translation(activeLocale)), 'RP05 · Operational')
  assert.deepEqual(page.sections.map(section => section.id), deviceManagement.sections.map(section => section.id))
})

test('the browser contribution mounts and leaves with its scoped Cordis dashboard effect', async t => {
  const context = new Context()
  t.after(() => context.fiber.dispose())
  const entries = new Set()
  class Dashboard extends Service {
    constructor(ctx) {
      super(ctx, 'platformDashboard')
    }

    register(entry) {
      this.ctx.effect(() => {
        entries.add(entry)
        return () => entries.delete(entry)
      })
    }
  }

  await context.use(Dashboard)
  const plugin = createDeviceBrowserPlugin({
    React: { createElement: () => {} },
    ManagementPage() {},
    request() { throw new Error('Rendering must use the host request client') },
  })
  const fiber = context.use(plugin)
  await fiber
  assert.equal(fiber.state, FiberState.ACTIVE)
  assert.equal(entries.size, 1)
  await fiber.dispose()
  assert.equal(entries.size, 0)
})
