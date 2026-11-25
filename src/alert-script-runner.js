// This process receives only one administrator-authored rule and a numeric snapshot.
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
process.once('message', async input => {
  const events = []
  const notify = (value, body, priority) => {
    if (events.length >= 4) return
    const notice = typeof value === 'string' ? { title: value, body, priority } : value
    if (!notice || typeof notice !== 'object' || typeof notice.title !== 'string' || !notice.title.trim() || notice.title.length > 160 ||
        /[\r\n\0]/.test(notice.title) || typeof notice.body !== 'string' || !notice.body.trim() || notice.body.length > 4000 ||
        /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(notice.body) ||
        notice.priority !== undefined && !['info', 'warning', 'critical'].includes(notice.priority)) return
    events.push({ title: notice.title, body: notice.body, ...(notice.priority && { priority: notice.priority }) })
  }
  try {
    const script = new AsyncFunction('metrics', 'parameters', 'notify', '"use strict";\n' + input.script)
    await script(Object.freeze(input.metrics), Object.freeze(input.parameters), notify)
    process.send?.({ events }, () => process.exit(0))
  } catch {
    process.send?.({ error: true }, () => process.exit(0))
  }
})
