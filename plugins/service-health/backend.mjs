import { defineServerPlugin } from '@cordiss/plugin-sdk/server'

import { normalizeHealthConfig, sampleService } from '../../src/health-probes.js'
export { normalizeHealthConfig, sampleService } from '../../src/health-probes.js'

const manualCooldown = 3_000

export function registerServiceHealth(ctx, config, sample = sampleService) {
  const lifetime = new AbortController()
  const cached = new Map()
  ctx.effect(() => () => lifetime.abort())
  function read(target, force) {
    const now = performance.now()
    const previous = cached.get(target.id)
    if (previous && (previous.running || now - previous.at < (force ? manualCooldown : config.intervalSeconds * 1000))) {
      return previous.result
    }
    const record = { running: true, at: now }
    record.result = sample(target, lifetime.signal).finally(() => { record.running = false })
    cached.set(target.id, record)
    return record.result
  }
  ctx.route('status', { permission: 'device:read' }, async (request, { principal }) => {
    if (principal?.kind !== 'user' || principal.credential?.kind !== 'session') {
      return { services: [], intervalSeconds: config.intervalSeconds, canConfigure: false }
    }
    const force = new URL(request.url, 'http://localhost').searchParams.get('refresh') === '1'
    const targets = config.targets.filter(target => !target.subjects || target.subjects.includes(principal.id))
    return { services: await Promise.all(targets.map(target => read(target, force))),
      intervalSeconds: config.intervalSeconds, canConfigure: new Set(principal.permissions).has('plugins:develop') }
  })
}

export default defineServerPlugin({
  id: 'service-health',
  Config: { '~standard': { version: 1, vendor: 'cordiss-service-health', validate(value) {
    try { return { value: normalizeHealthConfig(value) } }
    catch (error) { return { issues: [{ message: error.message }] } }
  } } },
  setup(ctx, config) { registerServiceHealth(ctx, config) },
})
