const defaultMessage = 'Hello from Cordis'
const maxMessageLength = 160

const Config = {
  '~standard': {
    version: 1,
    vendor: 'personal-platform',
    validate(value) {
      const config = value === undefined ? {} : value
      if (typeof config !== 'object' || config === null || Array.isArray(config)) {
        return { issues: [{ message: 'Example plugin configuration must be an object' }] }
      }

      const unknownKey = Object.keys(config).find((key) => key !== 'message')
      if (unknownKey !== undefined) {
        return { issues: [{ message: 'Unknown example plugin option', path: [unknownKey] }] }
      }

      const message = Object.hasOwn(config, 'message') ? config.message : defaultMessage
      if (typeof message !== 'string') {
        return { issues: [{ message: 'Message must be a string', path: ['message'] }] }
      }

      const trimmed = message.trim()
      if (trimmed.length === 0 || trimmed.length > maxMessageLength) {
        return { issues: [{ message: 'Message must contain 1 to 160 characters', path: ['message'] }] }
      }

      return { value: { message: trimmed } }
    },
  },
}

export default {
  name: 'example',
  inject: ['platformRoutes', 'platformActions'],
  Config,
  apply(ctx, config) {
    const hello = () => ({ message: config.message })
    ctx.platformRoutes.register('hello', { public: true }, hello)
    ctx.platformRoutes.register('protected', { permission: 'example:read' }, hello)
    ctx.platformActions.register('hello', {
      exposeToAi: true,
      permission: 'example:read',
      title: 'Read the CordisS greeting',
      description: 'Return the example plugin’s configured greeting.',
      readOnly: true,
      inputSchema: { type: 'object', additionalProperties: false },
      outputSchema: {
        type: 'object',
        properties: { message: { type: 'string', minLength: 1, maxLength: 160 } },
        required: ['message'],
        additionalProperties: false,
      },
    }, hello)
  },
}
