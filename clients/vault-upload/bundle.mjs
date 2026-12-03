import { rolldown } from 'rolldown'
import { writeFile } from 'node:fs/promises'
const bundle = await rolldown({ input: new URL('runtime.js', import.meta.url).pathname, platform: 'browser' })
try {
  const { output } = await bundle.generate({ format: 'iife', minify: true })
  if (output.length !== 1 || output[0].type !== 'chunk' || output[0].imports.length) throw Error('Expected a self-contained encryption runtime')
  await writeFile(process.argv[2], output[0].code, { mode: 0o600, flag: 'wx' })
} finally { await bundle.close() }
