import { pathToFileURL } from 'node:url'

const factories = new Map([
  ['model-services', 'createModelServicesPlugin'],
  ['proxy-services', 'createProxyServicesPlugin'],
])

export function credentialPluginFactory(id, module) {
  const name = factories.get(id)
  if (!name) return undefined
  const factory = module?.[name]
  if (module?.credentialContractVersion !== 1 || typeof factory !== 'function') {
    throw new Error(`${id} requires credential contract v1`)
  }
  return factory
}

export async function preflightCredentialPluginUpdate({ manifest, modulePath }) {
  if (!factories.has(manifest.id)) return
  const module = modulePath === undefined ? undefined : await import(pathToFileURL(modulePath).href)
  credentialPluginFactory(manifest.id, module)
}
