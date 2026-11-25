const messages = {
  'zh-CN': { title: '示例插件' },
  en: { title: 'Example plugin' },
}

export default {
  name: 'example-browser',
  inject: ['platformDashboard'],
  messages,
  apply(ctx) {
    ctx.platformDashboard.register({
      label: { key: 'title', fallback: messages['zh-CN'].title },
      endpoint: 'hello',
      read(payload) {
        if (typeof payload?.message !== 'string') throw new Error('Invalid example plugin response')
        return payload.message
      },
    })
  },
}
