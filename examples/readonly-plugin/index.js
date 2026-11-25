const defaultCounts = Object.freeze({ fiction: 2, reference: 1 })
const shelfNames = Object.keys(defaultCounts)
const maxShelfCount = 10000

const Config = {
  '~standard': {
    version: 1,
    vendor: 'cordiss-library-demo',
    validate(value = {}) {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return { issues: [{ message: 'Shelf counts must be supplied as an object' }] }
      }

      const counts = { ...defaultCounts }
      for (const [shelf, count] of Object.entries(value)) {
        if (!Object.hasOwn(defaultCounts, shelf)) {
          return { issues: [{ message: 'Unknown shelf', path: [shelf] }] }
        }
        if (!Number.isInteger(count) || count < 0 || count > maxShelfCount) {
          return { issues: [{ message: `Shelf count must be an integer from 0 to ${maxShelfCount}`, path: [shelf] }] }
        }
        counts[shelf] = count
      }
      return { value: Object.freeze(counts) }
    },
  },
}

export default {
  name: 'library-demo',
  inject: ['platformActions'],
  Config,
  apply(ctx, counts) {
    ctx.platformActions.register('count', {
      exposeToAi: true,
      permission: 'library-demo:read',
      title: 'Count sample library records',
      description: 'Count the synthetic records on one shelf or on all shelves.',
      inputSchema: {
        type: 'object',
        properties: { shelf: { type: 'string', enum: shelfNames } },
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: { count: { type: 'integer', minimum: 0, maximum: maxShelfCount * shelfNames.length } },
        required: ['count'],
        additionalProperties: false,
      },
      readOnly: true,
    }, ({ input }) => ({
      count: input.shelf === undefined
        ? Object.values(counts).reduce((total, count) => total + count, 0)
        : counts[input.shelf],
    }))
  },
}
