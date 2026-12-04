import { isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const namespace = '@cordiss/plugin-sdk/'
const sdkModule = (path) => fileURLToPath(new URL(path, import.meta.url))
const sdkEntrypoints = {
  browser: sdkModule('../sdk/browser.mjs'),
  react: sdkModule('../shared/react.mjs'),
  'jsx-runtime': sdkModule('../shared/jsx-runtime.mjs'),
  'jsx-dev-runtime': sdkModule('../shared/jsx-dev-runtime.mjs'),
  'react-dom': sdkModule('../shared/react-dom.mjs'),
  'react-dom/client': sdkModule('../shared/react-dom-client.mjs'),
}
const sharedSpecifiers = new Set([...Object.keys(sdkEntrypoints), 'ui'].map(name => namespace + name))
const sharedDependencies = ['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'react-dom', 'react-dom/client']
const privateRuntime = /^(?:react|react-dom|cordis|radix-ui|@radix-ui\/[^/]+|@?shadcn(?:-ui)?)(?:\/|$)/
const bundledRuntime = /\/node_modules\/(?:react|react-dom|cordis|radix-ui|@radix-ui\/[^/]+|@?shadcn(?:-ui)?)\//

export function sharedPluginRuntime({ hostUi, hostHtml }) {
  if (!isAbsolute(hostUi)) throw new TypeError('hostUi must be an absolute filename')
  if (hostHtml !== undefined && !isAbsolute(hostHtml)) throw new TypeError('hostHtml must be an absolute filename')
  const modules = Object.entries({ ...sdkEntrypoints, ui: hostUi }).map(([name, file]) => ({
    file,
    specifier: namespace + name,
    chunk: 'cordiss-sdk-' + name.replaceAll('/', '-'),
  }))
  let config
  return {
    name: 'cordiss-shared-plugin-runtime',
    config: () => ({
      resolve: { dedupe: ['react', 'react-dom', 'cordis'] },
      optimizeDeps: { include: sharedDependencies },
    }),
    configResolved(resolved) { config = resolved },
    buildStart() {
      if (config.command !== 'build') return
      for (const module of modules) {
        this.emitFile({ type: 'chunk', id: module.file, name: module.chunk, preserveSignature: 'strict' })
      }
    },
    transformIndexHtml: {
      order: 'post',
      handler(_, { bundle, server, filename }) {
        if (hostHtml && filename !== hostHtml) return
        if (!bundle && !server) return
        const imports = Object.fromEntries(modules.map(module => {
          if (server) return [module.specifier, config.base + '@fs' + module.file]
          const chunk = Object.values(bundle).find(output =>
            output.type === 'chunk' && output.facadeModuleId === module.file)
          if (!chunk) throw new Error('Missing CordisS shared runtime chunk: ' + module.specifier)
          return [module.specifier, config.base + chunk.fileName]
        }))
        return [{ tag: 'script', attrs: { type: 'importmap' }, children: JSON.stringify({ imports }), injectTo: 'head-prepend' }]
      },
    },
  }
}

export function cordissBrowserBuild({ entry, outDir = 'dist' }) {
  return {
    base: './',
    publicDir: false,
    oxc: { jsx: { runtime: 'automatic', importSource: '@cordiss/plugin-sdk' } },
    build: {
      outDir: resolve(outDir),
      emptyOutDir: true,
      lib: {
        entry: resolve(entry), formats: ['es'], fileName: () => 'browser.mjs', cssFileName: 'style',
      },
      rolldownOptions: {
        external: id => sharedSpecifiers.has(id),
        output: { codeSplitting: false },
      },
    },
    plugins: [{
      name: 'cordiss-plugin-build-boundary',
      enforce: 'pre',
      resolveId(id) {
        if (privateRuntime.test(id) || (id.startsWith(namespace) && !sharedSpecifiers.has(id))) {
          this.error('Use only the shared browser SDK for platform dependencies: ' + id)
        }
      },
      generateBundle(_, bundle) {
        for (const output of Object.values(bundle)) {
          if (output.type !== 'chunk') continue
          const runtimeModule = Object.keys(output.modules).find(id => bundledRuntime.test(id.replaceAll('\\', '/')))
          if (runtimeModule) this.error('Plugin bundled a private runtime module: ' + runtimeModule)
          for (const id of [...output.imports, ...output.dynamicImports]) {
            if (!sharedSpecifiers.has(id)) this.error('Unresolved browser plugin import: ' + id)
          }
        }
      },
    }],
  }
}
