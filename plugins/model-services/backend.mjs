import { defineServerPlugin } from '@cordiss/plugin-sdk/server'
import { normalizeModelServiceConfig, registerModelServices } from './server.js'
import { registerModelGateway } from './gateway.js'

export const credentialContractVersion = 1
export const fishMcpEgressContractVersion = 1

const Config = {
  '~standard': {
    version: 1,
    vendor: 'cordiss',
    validate(value) {
      try {
        return { value: normalizeModelServiceConfig(value) }
      } catch (error) {
        return { issues: [{ message: error instanceof TypeError ? error.message : 'Invalid model service configuration' }] }
      }
    },
  },
}

export function createModelServicesPlugin({ isActiveUser, dataDirectory, fishMcpFetcher } = {}) {
  return defineServerPlugin({
    id: 'model-services',
    Config,
    setup(ctx, config) {
      registerModelServices(ctx, config)
      registerModelGateway(ctx, { isActiveUser, dataDirectory, fishMcpFetcher })
    },
  })
}

export default createModelServicesPlugin()
