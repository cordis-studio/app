import { INTERNAL_ERROR, INVALID_PARAMS, ProtocolError, Server } from '@modelcontextprotocol/server'
import { ApiError, isActionId } from './client.mjs'

const burst = 20
const refillPerSecond = 1

function mcpTool({ id, title, description, inputSchema, outputSchema, readOnly }) {
  return {
    name: id,
    title,
    description,
    inputSchema,
    outputSchema,
    annotations: { readOnlyHint: readOnly },
  }
}

function actionError(code, message) {
  const text = JSON.stringify({ error: { code, message } })
  return { isError: true, content: [{ type: 'text', text }] }
}

export function createMcpServer(client, version) {
  const server = new Server({ name: 'cordiss', version }, {
    capabilities: { tools: {} },
    cacheHints: { 'tools/list': { ttlMs: 0, cacheScope: 'private' } },
  })

  // A local adapter limits tool invocation rate per process. The API remains
  // responsible for access control and operation-specific quotas.
  let available = burst
  let lastRefill = performance.now()

  async function listActions(options) {
    try {
      return await client.listActions(options)
    } catch (error) {
      const details = error instanceof ApiError ? { code: error.code } : undefined
      throw new ProtocolError(INTERNAL_ERROR, 'CordisS tool discovery failed.', details)
    }
  }

  server.setRequestHandler('tools/list', async (request, { mcpReq }) => {
    if (request.params?.cursor !== undefined) {
      throw new ProtocolError(INVALID_PARAMS, 'CordisS tools/list does not use cursors.')
    }
    const actions = await listActions({ signal: mcpReq.signal })
    const tools = actions.map(mcpTool).sort((left, right) => left.name.localeCompare(right.name, 'en'))
    return { tools }
  })

  server.setRequestHandler('tools/call', async ({ params }, { mcpReq }) => {
    if (!isActionId(params.name)) {
      throw new ProtocolError(INVALID_PARAMS, 'Unknown CordisS tool.')
    }
    const now = performance.now()
    available = Math.min(burst, available + (now - lastRefill) * refillPerSecond / 1000)
    lastRefill = now
    if (available < 1) return actionError('rate_limited', 'Retry after the CordisS tool rate limit resets.')
    available -= 1

    const options = { signal: mcpReq.signal }
    const actions = await listActions(options)
    const action = actions.find(({ id }) => id === params.name)
    if (!action) throw new ProtocolError(INVALID_PARAMS, 'Unknown CordisS tool.')
    mcpReq.signal.throwIfAborted()
    try {
      const result = await client.executeAction(action.id, params.arguments ?? {}, options)
      return { structuredContent: result, content: [{ type: 'text', text: JSON.stringify(result) }] }
    } catch (error) {
      if (error instanceof ApiError) return actionError(error.code, error.message)
      return actionError('tool_failed', 'CordisS tool execution failed.')
    }
  })

  return server
}
