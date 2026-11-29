import { Service } from 'cordis'
import { Readable } from 'node:stream'
import { authorize, isIdentifier, ServiceError } from './access.js'
import { storageProtocolVersion, taskProtocolVersion } from './protocol.js'
import { createStorageRuntime } from './runtime.js'
import { createVaultStorageProvider } from './vault-storage.js'

function copyPermissions(value) {
  if (!Array.isArray(value) && !(value instanceof Set)) return []
  return [...value].filter(permission => typeof permission === 'string')
}

function verifyUseSite({ verifyPrincipal, getPluginScope }, active) {
  return async (caller, receipt) => {
    if (!active()) throw new ServiceError('unavailable')
    if (!receipt) throw new ServiceError('unauthenticated')
    let current
    let plugin
    try {
      current = await verifyPrincipal(receipt)
      if (current) plugin = await getPluginScope(caller, current)
    } catch {
      throw new ServiceError('unavailable')
    }
    if (!active()) throw new ServiceError('unavailable')
    if (!isIdentifier(current?.id) || !['user', 'service'].includes(current.kind)) {
      throw new ServiceError('unauthenticated')
    }
    if (receipt.id !== current.id || receipt.kind !== current.kind || !isIdentifier(plugin?.id)) {
      throw new ServiceError('forbidden')
    }
    return {
      id: current.id,
      kind: current.kind,
      permissions: copyPermissions(current.permissions),
      plugin: { id: plugin.id, permissions: copyPermissions(plugin.permissions) },
    }
  }
}

class CapabilityService extends Service {
  constructor(ctx, name, version, methods) {
    super(ctx, name)
    Object.defineProperty(this, 'version', { value: version, enumerable: true })
    for (const [method, run] of Object.entries(methods)) {
      Object.defineProperty(this, method, {
        configurable: true,
        value(...args) {
          return run(this.ctx, ...args)
        },
      })
    }
  }
}

function registerStorage(ctx, storage, project) {
  const methods = Object.fromEntries(['list', 'mkdir', 'read', 'move', 'remove', 'quota'].map(name => [
    name,
    async (caller, receipt, ...args) => storage[name](await project(caller, receipt), ...args),
  ]))
  async function upload(caller, receipt, input, accept) {
    const source = input?.body instanceof Readable ? input.body : null
    const pendingError = () => {}
    source?.on('error', pendingError)
    try {
      const actor = await project(caller, receipt)
      return accept(actor, { ...input, refreshPrincipal: () => project(caller, receipt) })
    } finally {
      source?.removeListener('error', pendingError)
    }
  }
  methods.write = (caller, receipt, namespace, input) => upload(
    caller, receipt, input, (actor, verified) => storage.write(actor, namespace, verified),
  )
  methods.writeTree = async (caller, receipt, namespace, input) => storage.writeTree(
    await project(caller, receipt), namespace, { ...input, refreshPrincipal: () => project(caller, receipt) },
  )
  methods.writeTreeStream = async (caller, receipt, namespace, input) => storage.writeTreeStream(
    await project(caller, receipt), namespace, { ...input, refreshPrincipal: () => project(caller, receipt) },
  )
  methods.replace = (caller, receipt, namespace, id, input) => upload(
    caller, receipt, input, (actor, verified) => storage.replace(actor, namespace, id, verified),
  )
  new CapabilityService(ctx, 'platformStorage', storageProtocolVersion, methods)
}

function guardedRunner(project, caller, receipt, namespace, pluginId, run) {
  if (typeof run !== 'function') return run
  return async args => {
    const current = await project(caller, receipt)
    if (current.plugin.id !== pluginId) throw new ServiceError('forbidden')
    authorize(current, namespace, 'tasks:start')
    args.signal.throwIfAborted()
    return run(args)
  }
}

function registerTasks(ctx, tasks, project) {
  const methods = Object.fromEntries(['get', 'list', 'cancel'].map(name => [
    name,
    async (caller, receipt, ...args) => tasks[name](await project(caller, receipt), ...args),
  ]))
  methods.start = async (caller, receipt, namespace, options, worker, lifecycle) => {
    const actor = await project(caller, receipt)
    const guard = (scope, run) => guardedRunner(project, caller, receipt, scope, actor.plugin.id, run)
    if (namespace && typeof namespace === 'object' && options === undefined) {
      return tasks.start(actor, { ...namespace, run: guard(`${actor.kind}:${actor.id}`, namespace.run) })
    }
    return tasks.start(actor, namespace, options, guard(namespace, worker), lifecycle)
  }
  new CapabilityService(ctx, 'platformTasks', taskProtocolVersion, methods)
}

function registerVault(ctx, storage, { namespace, getPrincipal } = {}, project) {
  const provider = createVaultStorageProvider(storage, { namespace })
  new CapabilityService(ctx, 'platformVaultStorage', provider.version, {
    async open(caller, { ownerId, principal, signal } = {}) {
      const getReceipt = getPrincipal ? () => getPrincipal() : () => principal
      const currentActor = async () => {
        let receipt
        try {
          receipt = await getReceipt()
        } catch {
          throw new ServiceError('unavailable')
        }
        return project(caller, receipt)
      }
      const openCurrent = async () => provider.open({
        ownerId, principal: await currentActor(), signal, refreshPrincipal: currentActor,
      })
      await openCurrent()
      return Object.freeze(Object.fromEntries(['get', 'begin', 'stage', 'stageRemove', 'commit', 'abort'].map(name => [
        name,
        async (...args) => (await openCurrent())[name](...args),
      ])))
    },
  })
}

export const storagePlugin = {
  name: 'platform-storage',
  async apply(ctx, config) {
    if (typeof config?.verifyPrincipal !== 'function' || typeof config.getPluginScope !== 'function') {
      throw new ServiceError('invalid_input')
    }
    let active = true
    let runtime = config.runtime
    await ctx.effect(async () => {
      if (!runtime) {
        runtime = await createStorageRuntime(config)
        return async () => {
          active = false
          await runtime.close()
        }
      }
      // A host composition that supplied the runtime manages its lifecycle.
      return () => { active = false }
    }, 'local storage and task lifecycle')

    const project = verifyUseSite(config, () => active)
    registerStorage(ctx, runtime.storage, project)
    registerTasks(ctx, runtime.tasks, project)
    registerVault(ctx, runtime.storage, config.vault, project)
  },
}

export default storagePlugin
