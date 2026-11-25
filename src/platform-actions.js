import Ajv2020 from 'ajv/dist/2020.js'
import { FiberState, Service } from 'cordis'
import {
  actionFailure, actionsPath, discoverPermission, isActionId, isActionMetadata, isJsonObject, maxActionRequestBytes, maxActionResponseBytes,
} from '@personal-platform/action-protocol'

const permissionName = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*(?::[a-z][a-z0-9]*(?:-[a-z0-9]+)*)+$/

function compileSchema(ajv, value) {
  const json = JSON.stringify(value)
  if (!json || Buffer.byteLength(json) > 16 * 1024) {
    throw new Error('Action schemas must serialize to at most 16 KiB')
  }
  const schema = JSON.parse(json)
  return { schema, validate: ajv.compile(schema) }
}

export function createActionPlatform(pluginScope) {
  const registry = new Map()
  const ajv = new Ajv2020({ addUsedSchema: false, ownProperties: true })

  class PlatformActions extends Service {
    constructor(ctx) {
      super(ctx, 'platformActions')
    }

    register(name, definition, handler) {
      const ctx = this.ctx
      const pluginId = ctx[pluginScope]
      if (typeof pluginId !== 'string' || typeof name !== 'string') {
        throw new Error('Actions must be registered inside a mounted plugin')
      }
      const { exposeToAi, permission, title, description, inputSchema, outputSchema, readOnly, verification = false, requireHttps = false, allowLoopbackHttp = false } =
        definition ?? {}
      const id = `${pluginId}.${name}`
      const metadata = { id, title, description, inputSchema, outputSchema, readOnly }
      if (typeof exposeToAi !== 'boolean' || typeof verification !== 'boolean' || typeof requireHttps !== 'boolean' || typeof allowLoopbackHttp !== 'boolean' || (allowLoopbackHttp && !requireHttps) || (verification && exposeToAi) ||
          typeof permission !== 'string' ||
          permission.length > 128 || !permissionName.test(permission) ||
          !isActionMetadata(metadata) || typeof handler !== 'function') {
        throw new Error('Invalid action metadata, permission, handler, or AI exposure flag')
      }

      const input = compileSchema(ajv, inputSchema)
      const output = compileSchema(ajv, outputSchema)
      metadata.inputSchema = input.schema
      metadata.outputSchema = output.schema
      if (!isActionMetadata(metadata)) throw new Error('Action schemas must serialize as valid schemas')
      const action = { metadata, pluginId, permission, exposeToAi, handler, input, output, verification, requireHttps, allowLoopbackHttp, fiber: ctx.fiber }
      ctx.effect(() => {
        if (registry.has(id)) throw new Error(`Action already registered: ${id}`)
        registry.set(id, action)
        return () => { registry.delete(id) }
      }, `Action ${id}`)
    }
  }

  function activeAction(id) {
    const action = registry.get(id)
    return action?.fiber.state === FiberState.ACTIVE ? action : undefined
  }

  function policyFor(action) {
    const { permission, pluginId, exposeToAi, metadata: { id: actionId } } = action
    return { permission, pluginId, actionId, exposeToAi, requireHttps: action.requireHttps, allowLoopbackHttp: action.allowLoopbackHttp, isActive: () => activeAction(actionId) === action }
  }

  function installRoutes(registerSystemRoute, respond, browserOrigin, verificationService) {
    const fail = (status, error) => respond(status, { error })
    function verificationError(error) {
      if (error?.name === 'IdentityError') return fail(error.status, error.code)
      throw error
    }
    const removeList = registerSystemRoute(actionsPath, {
      permission: discoverPermission,
      credentialMode: 'api-key',
    }, async (_request, { checkPermission }) => {
      const visible = []
      for (const id of [...registry.keys()].sort()) {
        const action = activeAction(id)
        if (!action) continue
        const denied = await checkPermission(policyFor(action))
        if (denied?.status >= 500) return fail(denied.status, denied.error)
        if (!denied) visible.push(action)
      }

      const actions = []
      let size = Buffer.byteLength('{"actions":[]}')
      for (const action of visible) {
        if (activeAction(action.metadata.id) !== action) continue
        size += Buffer.byteLength(JSON.stringify(action.metadata)) + (actions.length ? 1 : 0)
        if (size > maxActionResponseBytes) return fail(500, 'catalog_too_large')
        actions.push(action.metadata)
      }
      return { actions }
    })

    let removeRun, removeVerification
    try {
      removeVerification = registerSystemRoute(actionsPath + '/:id/verification', {
        method: 'POST', body: 'json', maxBodyBytes: maxActionRequestBytes,
        credentialMode: 'actions', browserOrigin,
        resolveAccess({ id }) {
          const action = isActionId(id) && activeAction(id)
          return action?.verification ? policyFor(action) : null
        },
      }, (_request, { params, input: body, principal }) => {
        const action = activeAction(params.id)
        if (!action?.verification) return fail(404, 'not_found')
        if (!isJsonObject(body) || !Object.hasOwn(body, 'input') || Object.keys(body).length !== 1 ||
            !action.input.validate(body.input)) return fail(400, 'invalid_input')
        const service = verificationService()
        if (!service) return fail(503, 'verification_unavailable')
        try { return service.begin(principal, action, body.input) } catch (error) { return verificationError(error) }
      })
      removeRun = registerSystemRoute(actionsPath + '/:id', {
        method: 'POST',
        body: 'json',
        maxBodyBytes: maxActionRequestBytes,
        credentialMode: 'actions',
        browserOrigin,
        resolveAccess({ id }) {
          const action = isActionId(id) && activeAction(id)
          return action ? policyFor(action) : null
        },
      }, async (_request, { params, input: body, principal, reauthorize, signal, trustedOrigin, trustedTransport }) => {
        const action = activeAction(params.id)
        if (!action) return fail(404, 'not_found')
        if (!isJsonObject(body) || Object.keys(body).some(key => key !== 'input' && (!action.verification || key !== 'verification')) ||
            !Object.hasOwn(body, 'input') || !action.input.validate(body.input)) {
          return fail(400, 'invalid_input')
        }
        if (action.verification) {
          const service = verificationService()
          if (!service) return fail(503, 'verification_unavailable')
          if (typeof body.verification !== 'string') return fail(403, 'verification_required')
          try { service.consume(principal, body.verification, action, body.input) } catch (error) { return verificationError(error) }
        }

        let result
        try {
          result = await action.handler(Object.freeze({ input: body.input, principal, reauthorize, signal, trustedOrigin, trustedTransport }))
        } catch (error) {
          const failure = actionFailure(error)
          if (failure) return respond(failure.status, { error: failure.error })
          throw error
        }
        let encoded
        try {
          encoded = JSON.stringify({ result })
        } catch {
          return fail(500, 'invalid_output')
        }
        if (Buffer.byteLength(encoded) > maxActionResponseBytes) return fail(500, 'invalid_output')
        const { result: serialized } = JSON.parse(encoded)
        return isJsonObject(serialized) && action.output.validate(serialized)
          ? { result: serialized }
          : fail(500, 'invalid_output')
      })
    } catch (error) {
      removeVerification?.()
      removeList()
      throw error
    }

    return () => {
      removeRun()
      removeVerification()
      removeList()
    }
  }

  return { PlatformActions, installRoutes }
}
