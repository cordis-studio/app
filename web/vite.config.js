import { fileURLToPath } from 'node:url'
import { sharedPluginRuntime } from '@cordiss/plugin-sdk/build'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [
    tailwindcss(),
    sharedPluginRuntime({
      hostUi: fileURLToPath(new URL('./src/shared-ui.jsx', import.meta.url)),
    }),
  ],
})
