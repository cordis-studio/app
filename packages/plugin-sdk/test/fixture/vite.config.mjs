import { fileURLToPath } from 'node:url'
import { sharedPluginRuntime } from '../../host/vite.mjs'

export default {
  root: fileURLToPath(new URL('.', import.meta.url)),
  cacheDir: fileURLToPath(new URL('../../node_modules/.vite-sdk', import.meta.url)),
  plugins: [
    sharedPluginRuntime({ hostUi: fileURLToPath(new URL('./ui.jsx', import.meta.url)) }),
  ],
  build: {
    outDir: 'dist',
  },
}
