import { FiberState, Service } from 'cordis'

export function createBrowserI18n(pluginScope, localeStore) {
  class BrowserI18n extends Service {
    constructor(ctx) {
      super(ctx, 'platformI18n')
    }

    scope() {
      const ctx = this.ctx
      const i18n = ctx[pluginScope]?.i18n
      const state = ctx.fiber.state
      if (!i18n || (state !== FiberState.LOADING && state !== FiberState.ACTIVE)) {
        throw new Error('Browser messages require an active plugin context')
      }
      return i18n
    }
  }

  function mount(context, record, component, config) {
    const { id } = record
    return context.extend({ [pluginScope]: record }).use({
      name: `browser:${id}`,
      async apply(ctx) {
        ctx.effect(() => {
          const { scope, dispose } = localeStore.mountScope(`plugin:${id}`, component?.messages)
          record.i18n = scope
          return () => {
            record.i18n = undefined
            dispose()
          }
        }, `browser messages: ${id}`)

        const fiber = record.fiber = ctx.use(component, config)
        await fiber
        if (fiber.state !== FiberState.ACTIVE) throw new Error(`Browser plugin did not activate: ${id}`)
      },
    })
  }

  return { Component: BrowserI18n, mount }
}
