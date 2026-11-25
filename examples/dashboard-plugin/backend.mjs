import { loadavg } from 'node:os'

// This plain definition is validated by the server SDK when the host mounts it.
export default {
  id: 'system-load-widget',
  setup(ctx) {
    ctx.route('snapshot', { permission: 'device:read' }, () => ({
      // Node reports zero-filled load averages on Windows, not measured data.
      load: process.platform === 'win32' ? null : loadavg(),
      sampledAt: Date.now(),
    }))
  },
}
