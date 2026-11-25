import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const root = new URL('../', import.meta.url)
const run = promisify(execFile)
const vite = fileURLToPath(new URL('node_modules/vite/bin/vite.js', root))
const known = new Set(['media-subscriptions', 'model-services', 'proxy-services', 'service-health', 'file-checksum'])
const selected = [...new Set(process.argv.slice(2))]
if (selected.some(id => !known.has(id))) throw new TypeError('Unknown bundled plugin')
// Plugin builds are memory intensive; build them sequentially so small NAS
// devices do not need enough RAM for every catalog build at once.
for (const id of (selected.length ? selected : [...known])) {
  const cwd = fileURLToPath(new URL(`plugins/${id}/`, root))
  const manifest = JSON.parse(await readFile(new URL(`plugins/${id}/cordiss.plugin.json`, root), 'utf8'))
  for (const side of ['browser', 'backend']) {
    if (!manifest.entries[side]) continue
    const config = fileURLToPath(new URL(`vite-catalog-${side}.mjs`, import.meta.url))
    try {
      await run(process.execPath, [vite, 'build', '--config', config], { cwd })
    } catch (error) {
      if (error.stderr) process.stderr.write(error.stderr)
      throw new Error(`Could not build ${id} ${side}`)
    }
  }
  console.log(`Built ${id}`)
}
