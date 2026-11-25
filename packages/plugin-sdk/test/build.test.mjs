import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { build } from 'vite'
import { cordissBrowserBuild } from '../host/vite.mjs'

test('compiled plugin JSX leaves only the shared runtime and UI references', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-build-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const entry = join(directory, 'source.jsx')
  const outDir = join(directory, 'dist')
  await writeFile(entry, [
    "import { useState } from '@cordiss/plugin-sdk/react'",
    "import { Button } from '@cordiss/plugin-sdk/ui'",
    'export default function Page() {',
    "  const [state] = useState('test'); return <Button>{state}</Button>",
    '}',
  ].join('\n'))
  await build({ ...cordissBrowserBuild({ entry, outDir }), logLevel: 'silent', configFile: false })
  const bundle = await readFile(join(outDir, 'browser.mjs'), 'utf8')
  for (const specifier of ['react', 'ui', 'jsx-runtime']) assert.ok(bundle.includes('@cordiss/plugin-sdk/' + specifier))
  assert.doesNotMatch(bundle, /react\.production|react\.development|CLIENT_INTERNALS/)
  await writeFile(entry, "export { useState } from 'react'")
  await assert.rejects(build({ ...cordissBrowserBuild({ entry, outDir }), logLevel: 'silent', configFile: false }),
    /Use only the shared browser SDK for platform dependencies: react/)
})
