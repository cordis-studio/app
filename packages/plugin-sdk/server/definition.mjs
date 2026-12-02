const pluginId = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

export { permitsTrustedTransport } from './trusted-transport.mjs'

export function defineServerPlugin({ id, Config, actions, setup } = {}) {
  if (typeof id !== 'string' || id.trim() !== id || !pluginId.test(id)) {
    throw new TypeError('Server plugin requires a valid plugin ID')
  }
  if (typeof setup !== 'function') {
    throw new TypeError(`Server plugin ${id} requires a setup function`)
  }

  if (Config !== undefined) {
    const schema = Config?.['~standard']
    if (schema?.version !== 1 || typeof schema.validate !== 'function') {
      throw new TypeError(`Server plugin ${id} requires a Standard Schema v1 Config`)
    }
  }
  if (actions !== undefined && typeof actions !== 'boolean') {
    throw new TypeError(`Server plugin ${id} actions must be a boolean`)
  }

  return Object.freeze({ id, Config, actions, setup })
}
