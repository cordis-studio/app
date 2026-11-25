import { fileURLToPath } from 'node:url'

export default {
  resolve: {
    alias: { '@cordiss/plugin-sdk/server': fileURLToPath(new URL('../server/definition.mjs', import.meta.url)) },
  },
  build: {
    lib: { entry: 'backend.mjs', formats: ['es'], fileName: () => 'backend.mjs' },
    emptyOutDir: false,
  },
}
