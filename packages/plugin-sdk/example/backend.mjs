import { defineServerPlugin } from '@cordiss/plugin-sdk/server'

export default defineServerPlugin({
  id: 'sdk-example',
  actions: true,
  setup(ctx, config) {
    ctx.route('hello', { public: true }, () => ({ message: config?.message ?? 'CordisS' }))
    ctx.route('detail', { permission: 'example:read' }, () => ({ ready: true }))
    ctx.platformActions.register('verified-increase', {
      permission: 'example:read', verification: true, readOnly: false,
      title: 'Increase example progress', description: 'Return the confirmed progress increment.',
      inputSchema: { type: 'object', properties: { amount: { type: 'integer', minimum: 1, maximum: 3 } },
        required: ['amount'], additionalProperties: false },
      outputSchema: { type: 'object', properties: { amount: { type: 'integer' } },
        required: ['amount'], additionalProperties: false },
    }, ({ input }) => ({ amount: input.amount }))
  },
})
