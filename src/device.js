import { createDevicePlugin } from '@personal-platform/device-plugin'
import { hasPermission } from '@personal-platform/identity-plugin/access'
import { createColimaCapacitySampler } from './drivers/colima-capacity.js'
import { createDockerSocketEngine } from './drivers/docker-engine.js'
import { createDockerHostGuard } from './drivers/docker-host-guard.js'
import { createXiaomiNasAdapter } from './drivers/xiaomi-nas.js'
import { httpResponse } from './host.js'

export function mountDevice(host, { xiaomi, docker, dockerConfig } = {}) {
  const { rootBudget, standalone = false, ...engineOptions } = docker ?? {}
  const { colimaProfile, ...budgetOptions } = rootBudget ?? {}
  if (typeof standalone !== 'boolean' || (standalone && (xiaomi || budgetOptions.statfs !== undefined)) ||
      (!standalone && colimaProfile !== undefined)) {
    throw new TypeError('Standalone Docker settings require a dedicated Colima connection without a NAS adapter')
  }
  const nas = xiaomi && createXiaomiNasAdapter(xiaomi)
  const engine = docker && createDockerSocketEngine(engineOptions)
  const checkDockerHost = standalone
    ? createDockerHostGuard({
      ...budgetOptions,
      statfs: createColimaCapacitySampler({ profile: colimaProfile, socketPath: engineOptions.socketPath }),
    })
    : rootBudget && createDockerHostGuard(budgetOptions)
  const component = createDevicePlugin({
    nas,
    engine,
    dockerConfig,
    standaloneDocker: standalone,
    checkDockerHost,
  })
  return host.mountPlugin('device', {
    ...component,
    inject: [...component.inject, 'platformRoutes'],
    apply(ctx) {
      ctx.platformRoutes.register('connections', { permission: 'device:read' }, (_request, { principal }) => {
        if (principal?.kind !== 'user' || principal.credential?.kind !== 'session') {
          return httpResponse(403, { error: 'forbidden' })
        }
        return { nas: Boolean(nas), docker: Boolean(engine) && hasPermission(principal, 'docker:read') }
      })
      return component.apply(ctx)
    },
  })
}
