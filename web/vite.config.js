import { fileURLToPath } from 'node:url'
import { sharedPluginRuntime } from '@cordiss/plugin-sdk/build'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vite'

export default defineConfig({
  build: { rolldownOptions: { input: {
    index: fileURLToPath(new URL('./index.html', import.meta.url)),
    vaultUpload: fileURLToPath(new URL('./vault-upload.html', import.meta.url)),
  } } },
  plugins: [
    tailwindcss(),
    sharedPluginRuntime({
      hostUi: fileURLToPath(new URL('./src/shared-ui.jsx', import.meta.url)),
      hostHtml: fileURLToPath(new URL('./index.html', import.meta.url)),
    }),
  ],
})
