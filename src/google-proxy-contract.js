import { pathToFileURL } from 'node:url'
import { preflightCredentialPluginUpdate } from './credential-plugin-factory.js'

// Only a Google-egress launch depends on the proxy's private TLS listener.
// Normal launches keep the legacy plugin contract and update behavior.
export function requireGoogleProxyBackend(manifest, googleEgressEnabled, fishMcpEgressEnabled = false) {
  if (googleEgressEnabled && manifest?.id === 'proxy-services' &&
      (typeof manifest.entries?.backend !== 'string' || !manifest.entries.backend)) {
    throw new Error('proxy-services requires an internal proxy TLS backend')
  }
  if (fishMcpEgressEnabled && manifest?.id === 'model-services' &&
      (typeof manifest.entries?.backend !== 'string' || !manifest.entries.backend)) {
    throw new Error('model-services requires a Fish MCP egress backend')
  }
}

export function requireGoogleProxyTlsContract(id, module, googleEgressEnabled, googleApiResolution, googleDnsTcpSelected = false, googleImageResolution, fishMcpEgressEnabled = false) {
  if ((googleEgressEnabled || googleApiResolution === 'gateway-v1' || googleImageResolution === 'gateway-image-v1') && id === 'proxy-services' &&
      module?.internalProxyTlsContractVersion !== 1) {
    throw new Error('proxy-services requires internal proxy TLS contract v1')
  }
  if (id === 'proxy-services' && googleApiResolution === 'gateway-v1' &&
      (!googleEgressEnabled || module?.internalProxyGatewayResolutionContractVersion !== 1)) {
    throw new Error('proxy-services requires gateway resolution contract v1')
  }
  if (id === 'proxy-services' && googleDnsTcpSelected &&
      (!googleEgressEnabled || googleApiResolution !== 'gateway-v1' || module?.internalProxyGoogleDnsTcpContractVersion !== 1)) {
    throw new Error('proxy-services requires Google DNS TCP contract v1')
  }
  if (id === 'proxy-services' && googleImageResolution === 'gateway-image-v1' &&
      (!googleEgressEnabled || module?.internalProxyGatewayImageResolutionContractVersion !== 1)) {
    throw new Error('proxy-services requires gateway image resolution contract v1')
  }
  if (fishMcpEgressEnabled && id === 'proxy-services' && module?.internalProxyFishMcpResolutionContractVersion !== 1) {
    throw new Error('proxy-services requires Fish MCP gateway resolution contract v1')
  }
  if (fishMcpEgressEnabled && id === 'model-services' && module?.fishMcpEgressContractVersion !== 1) {
    throw new Error('model-services requires Fish MCP egress contract v1')
  }
}

export async function preflightGoogleProxyUpdate({ manifest, modulePath }, googleEgressEnabled, googleApiResolution, googleDnsTcpSelected = false, googleImageResolution, fishMcpEgressEnabled = false) {
  requireGoogleProxyBackend(manifest, googleEgressEnabled || googleDnsTcpSelected || googleImageResolution === 'gateway-image-v1', fishMcpEgressEnabled)
  await preflightCredentialPluginUpdate({ manifest, modulePath })
  if (((googleEgressEnabled || googleApiResolution === 'gateway-v1' || googleDnsTcpSelected || googleImageResolution === 'gateway-image-v1') && manifest.id === 'proxy-services') ||
      (fishMcpEgressEnabled && ['proxy-services', 'model-services'].includes(manifest.id))) {
    const module = modulePath === undefined ? undefined : await import(pathToFileURL(modulePath).href)
    requireGoogleProxyTlsContract(manifest.id, module, googleEgressEnabled, googleApiResolution, googleDnsTcpSelected, googleImageResolution, fishMcpEgressEnabled)
  }
}
