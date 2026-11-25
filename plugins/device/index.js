import { deviceActionDescriptors } from './src/actions.js'
import { normalizeContainerLogInput, projectContainerDetail } from './src/container-details.js'
import { projectContainerStats } from './src/container-stats.js'
import { projectDockerInfrastructure } from './src/docker-infrastructure.js'
import {
  assertCreateName,
  assertMutableContainer,
  assertVendorIdentityConfigured,
  createContainerBody,
  normalizeContainerOperation,
  normalizeCreate,
  normalizeImageOperation,
  normalizePull,
  projectContainers,
  projectDockerInfo,
  projectImageDetail,
  projectImages,
  validateDockerConfig,
  validateImageInspection,
} from './src/docker-policy.js'

class DeviceActionError extends Error {
  constructor(code, status) {
    super(code)
    this.code = code
    this.status = status
  }
}

function invalidInput() {
  throw new DeviceActionError('invalid_input', 400)
}

function emptyInput(input) {
  if (input === undefined) return
  if (!input || Object.getPrototypeOf(input) !== Object.prototype || Reflect.ownKeys(input).length) invalidInput()
}

function requirePort(port, code = 'docker_not_configured') {
  if (!port) throw new DeviceActionError(code, 503)
  return port
}

const containerMutations = {
  start: { call: 'startContainer', phase: 'starting', budget: 'start' },
  stop: { call: 'stopContainer', phase: 'stopping' },
  restart: { call: 'restartContainer', phase: 'restarting', budget: 'start' },
  remove: { call: 'removeContainer', phase: 'removing' },
}
const removableStates = new Set(['created', 'exited', 'dead'])
const taskErrors = new Map([
  ['docker_insufficient_space', ['task_insufficient_space', 507]],
  ['engine_timeout', ['task_timed_out', 504]],
  ['docker_preflight_timeout', ['task_timed_out', 504]],
  ['docker_root_mismatch', ['task_configuration_invalid', 503]],
  ['docker_resource_limits_unavailable', ['task_limits_unavailable', 503]],
  ['docker_host_status_unavailable', ['task_dependency_unavailable', 503]],
  ['engine_unavailable', ['task_dependency_unavailable', 503]],
])

export function createDevicePlugin({
  nas, engine, tasks: testTasks, dockerConfig, checkDockerHost, standaloneDocker = false,
} = {}) {
  const config = validateDockerConfig(dockerConfig)
  const hasBudget = typeof checkDockerHost === 'function'
  if (typeof standaloneDocker !== 'boolean' ||
      (standaloneDocker && (!engine || nas || !hasBudget || config.vendorContainerId !== undefined))) {
    throw new TypeError('Standalone Docker requires a separate engine and a filesystem budget')
  }
  const stopAvailable = standaloneDocker || config.vendorContainerId !== undefined
  const managementAvailable = stopAvailable && hasBudget
  const imageCleanupEnabled = standaloneDocker && typeof engine?.removeImage === 'function'

  async function enqueue(kind, { principal, reauthorize, lifetimeSignal, tasks }, perform) {
    if (typeof reauthorize !== 'function' || typeof tasks?.start !== 'function') {
      throw new DeviceActionError('docker_mutation_unavailable', 503)
    }
    if (typeof principal?.id !== 'string' || !principal.id || !['user', 'service'].includes(principal.kind)) {
      throw new DeviceActionError('forbidden', 403)
    }

    const docker = requirePort(engine)
    if (!stopAvailable) assertVendorIdentityConfigured(config)
    const budget = ['pull', 'create'].includes(kind) ? kind : containerMutations[kind]?.budget
    if (budget && !managementAvailable) {
      throw new DeviceActionError('docker_host_not_configured', 503)
    }
    const taskId = await tasks.start(principal, {
      kind: `docker.${kind}`,
      signal: lifetimeSignal,
      async run({ signal: taskSignal, reportProgress } = {}) {
        const signal = joinSignals(lifetimeSignal, taskSignal)
        signal.throwIfAborted()
        await reportProgress?.({ phase: 'validating' })
        async function assertAuthorized() {
          signal.throwIfAborted()
          let allowed
          try {
            allowed = await reauthorize()
          } catch {
            throw new DeviceActionError('authorization_unavailable', 503)
          }
          if (allowed !== true) throw new DeviceActionError('forbidden', 403)
          signal.throwIfAborted()
        }
        await assertAuthorized()

        async function observeUnknownResult(observe) {
          await reconcileAfterWrite(observe, reauthorize, lifetimeSignal)
          throw new DeviceActionError('task_outcome_uncertain', 502)
        }
        async function write(execute, observe, verify = value => value, beforeDispatch) {
          if (budget) await checkDockerHost(budget, docker, signal)
          await reportProgress?.({ phase: 'dispatching' })
          if (beforeDispatch) await beforeDispatch()
          await assertAuthorized()
          let response
          try {
            response = await execute()
          } catch (error) {
            if (error?.code !== 'engine_write_uncertain') throw error
            return observeUnknownResult(observe)
          }
          try {
            return await verify(response)
          } catch {
            return observeUnknownResult(observe)
          }
        }

        try {
          return await perform(docker, signal, reportProgress, write)
        } catch (error) {
          const mapped = taskErrors.get(error?.code)
          if (mapped) throw new DeviceActionError(...mapped)
          throw error
        }
      },
    })
    if (typeof taskId !== 'string' || !taskId) throw new DeviceActionError('task_unavailable', 503)
    return { taskId }
  }

  async function requireListedContainer(docker, id, signal) {
    const target = projectContainers(await docker.containers(signal, { fresh: true }), config).find(container => container.id === id)
    if (!target) throw new DeviceActionError('engine_resource_not_found', 404)
    return target
  }

  function assertManagedTarget(target) {
    if (target.protected) throw new DeviceActionError('protected_container', 403)
    if (!target.managed) throw new DeviceActionError('unmanaged_container', 403)
  }

  async function reauthorizeLogs(reauthorize) {
    let allowed
    try {
      allowed = await reauthorize()
    } catch {
      throw new DeviceActionError('authorization_unavailable', 503)
    }
    if (allowed !== true) throw new DeviceActionError('forbidden', 403)
  }

  function changeState(context, action) {
    const { id } = normalizeContainerOperation(context.input)
    const { call, phase } = containerMutations[action]
    return enqueue(action, context, async (docker, signal, reportProgress, write) => {
      await reportProgress?.({ phase })
      if (typeof docker[call] !== 'function') throw new DeviceActionError('device_unavailable', 503)
      const target = await requireListedContainer(docker, id, signal)
      assertManagedTarget(target)
      const inspection = await docker.inspectContainer(id, signal)
      assertMutableContainer(inspection, id, config)
      if (action === 'restart' && (target.state !== 'running' || inspection.State?.Status !== 'running')) {
        throw new DeviceActionError('docker_container_not_running', 409)
      }
      if (action === 'remove' && (!removableStates.has(target.state) || !removableStates.has(inspection.State?.Status))) {
        throw new DeviceActionError('docker_container_active', 409)
      }
      await write(
        () => docker[call](id, signal),
        currentSignal => docker.inspectContainer(id, currentSignal),
      )
      return { containerId: id }
    })
  }

  async function readImage(docker, id, signal) {
    const images = projectImages(await docker.images(signal, { fresh: true }))
    const summary = images.find(image => image.id === id)
    if (!summary) throw new DeviceActionError('engine_resource_not_found', 404)
    const [inspected, containers] = await Promise.all([
      docker.inspectImage(id, signal),
      docker.containers(signal, { fresh: true }),
    ])
    return projectImageDetail(inspected, summary, containers, config, imageCleanupEnabled)
  }

  async function assertImageRemovable(docker, id, signal) {
    const { removeBlocked } = await readImage(docker, id, signal)
    if (removeBlocked) {
      throw new DeviceActionError(removeBlocked, removeBlocked === 'image_not_approved' ? 403 : 409)
    }
  }

  async function readInfrastructure(type, { input, signal }) {
    emptyInput(input)
    const docker = requirePort(engine)
    if (typeof docker[type] !== 'function') throw new DeviceActionError('device_unavailable', 503)
    // A separate container lookup can fail while the infrastructure listing
    // is usable. Leave usage unknown in that case, rather than claiming zero.
    const [inventory, containers] = await Promise.all([
      docker[type](signal, { fresh: true }),
      docker.containers(signal).catch(error => {
        if (signal?.aborted) throw error
        return undefined
      }),
    ])
    return projectDockerInfrastructure(type, inventory, containers)
  }

  const handlers = {
    status({ input, signal }) {
      emptyInput(input)
      return requirePort(nas, 'nas_not_configured').status(signal)
    },
    async 'docker-status'({ input, signal }) {
      emptyInput(input)
      const snapshot = await requirePort(engine).info(signal)
      return { engine: projectDockerInfo(snapshot), allowedImages: [...config.allowedImages], managementAvailable, stopAvailable }
    },
    async images({ input, signal }) {
      emptyInput(input)
      return { images: projectImages(await requirePort(engine).images(signal)) }
    },
    async 'image-detail'({ input, signal }) {
      const { id } = normalizeImageOperation(input)
      return { image: await readImage(requirePort(engine), id, signal) }
    },
    async containers({ input, signal }) {
      emptyInput(input)
      return { containers: projectContainers(await requirePort(engine).containers(signal), config) }
    },
    volumes: context => readInfrastructure('volumes', context),
    networks: context => readInfrastructure('networks', context),
    async 'container-detail'({ input, signal }) {
      const { id } = normalizeContainerOperation(input)
      const docker = requirePort(engine)
      const target = await requireListedContainer(docker, id, signal)
      return { container: projectContainerDetail(target, await docker.inspectContainer(id, signal), config) }
    },
    async 'container-stats'({ input, signal }) {
      const { id } = normalizeContainerOperation(input)
      const docker = requirePort(engine)
      const target = await requireListedContainer(docker, id, signal)
      if (target.state !== 'running') throw new DeviceActionError('docker_container_not_running', 409)
      if (typeof docker.containerStats !== 'function') throw new DeviceActionError('device_unavailable', 503)
      return { stats: projectContainerStats(id, await docker.containerStats(id, signal)) }
    },
    async 'container-logs'({ input, signal, reauthorize }) {
      const { id, tail } = normalizeContainerLogInput(input)
      const docker = requirePort(engine)
      if (!stopAvailable) assertVendorIdentityConfigured(config)
      if (typeof docker.containerLogs !== 'function') throw new DeviceActionError('device_unavailable', 503)
      const target = await requireListedContainer(docker, id, signal)
      assertManagedTarget(target)
      const inspected = await docker.inspectContainer(id, signal)
      assertMutableContainer(inspected, id, config)
      await reauthorizeLogs(reauthorize)
      signal.throwIfAborted()
      const result = await docker.containerLogs(id, { tail, tty: inspected.Config.Tty === true, signal })
      await reauthorizeLogs(reauthorize)
      signal.throwIfAborted()
      if (typeof result?.text !== 'string' || Buffer.byteLength(result.text) > 256 * 1024 || typeof result.truncated !== 'boolean') {
        throw new DeviceActionError('invalid_engine_response', 502)
      }
      return { text: result.text, truncated: result.truncated }
    },
    pull(context) {
      const { image } = normalizePull(context.input, config)
      return enqueue('pull', context, async (docker, signal, reportProgress, write) => {
        await reportProgress?.({ phase: 'pulling' })
        return write(
          () => docker.pullImage(image, signal),
          currentSignal => docker.inspectImage(image, currentSignal),
          async () => {
            await reportProgress?.({ phase: 'verifying' })
            const imageId = validateImageInspection(await docker.inspectImage(image, signal), image, { forCreate: false })
            return { imageId }
          },
        )
      })
    },
    create(context) {
      const { name, image } = normalizeCreate(context.input, config)
      return enqueue('create', context, async (docker, signal, reportProgress, write) => {
        await reportProgress?.({ phase: 'creating' })
        const imageId = validateImageInspection(await docker.inspectImage(image, signal), image)
        assertCreateName(name, await docker.containers(signal, { fresh: true }), config)
        const body = createContainerBody(imageId, config)
        return write(
          () => docker.createContainer(name, body, signal),
          currentSignal => docker.containers(currentSignal, { fresh: true }),
          result => {
            if (typeof result?.Id !== 'string' || !/^[a-f0-9]{64}$/.test(result.Id)) {
              throw new DeviceActionError('invalid_engine_response', 502)
            }
            return { containerId: result.Id }
          },
        )
      })
    },
    start: context => changeState(context, 'start'),
    stop: context => changeState(context, 'stop'),
    restart: context => changeState(context, 'restart'),
    remove: context => changeState(context, 'remove'),
    async 'remove-image'(context) {
      const { id } = normalizeImageOperation(context.input)
      if (!imageCleanupEnabled) throw new DeviceActionError('image_cleanup_disabled', 403)
      await assertImageRemovable(requirePort(engine), id, context.signal)
      return enqueue('remove-image', context, async (docker, signal, reportProgress, write) => {
        await reportProgress?.({ phase: 'removing_image' })
        return write(
          () => docker.removeImage(id, signal),
          currentSignal => docker.inspectImage(id, currentSignal),
          async () => {
            try {
              await docker.inspectImage(id, signal)
            } catch (error) {
              if (error?.code === 'engine_resource_not_found') return { imageId: id }
              throw error
            }
            throw new DeviceActionError('engine_conflict', 409)
          },
          () => assertImageRemovable(docker, id, signal),
        )
      })
    },
  }

  return {
    name: 'device',
    inject: testTasks === undefined ? ['platformActions', 'platformTasks'] : ['platformActions'],
    apply(ctx) {
      const tasks = testTasks ?? ctx.platformTasks
      const lifetime = new AbortController()
      ctx.effect(() => () => lifetime.abort())
      for (const [name, descriptor] of Object.entries(deviceActionDescriptors)) {
        ctx.platformActions.register(name, descriptor, context => {
          const signal = joinSignals(lifetime.signal, context.signal)
          signal.throwIfAborted()
          return handlers[name]({ ...context, signal, lifetimeSignal: lifetime.signal, tasks })
        })
      }
    },
  }
}

function joinSignals(lifetime, operation) {
  return operation ? AbortSignal.any([lifetime, operation]) : lifetime
}

async function reconcileAfterWrite(observe, reauthorize, lifetime) {
  const signal = joinSignals(lifetime, AbortSignal.timeout(5000))
  if (signal.aborted) return
  let stop
  const deadline = new Promise(resolve => { stop = resolve })
  signal.addEventListener('abort', stop, { once: true })

  try {
    await Promise.race([deadline, (async () => {
      if (await reauthorize() !== true) return
      signal.throwIfAborted()
      await observe(signal)
    })()])
  } catch {
    // A missing or unreadable observation cannot establish the write outcome.
  } finally {
    signal.removeEventListener('abort', stop)
  }
}

export { deviceActionDescriptors }
