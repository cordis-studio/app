import { fileURLToPath } from 'node:url'

export default {
  resolve: {
    alias: { '@cordiss/plugin-sdk/server': fileURLToPath(new URL('../packages/plugin-sdk/server/definition.mjs', import.meta.url)) },
  },
  build: {
    target: 'node22',
    lib: { entry: 'backend.mjs', formats: ['es'], fileName: () => 'backend.mjs' },
    emptyOutDir: false,
    rolldownOptions: { external: id => id.startsWith('node:') },
  },
}
