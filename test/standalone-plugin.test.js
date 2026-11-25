import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { createHost } from '../src/host.js'

const npmPath = process.env.npm_execpath
const npm = npmPath === undefined ? 'npm' : process.execPath
const npmArgs = npmPath === undefined ? [] : [npmPath]
const run = promisify(execFile)
const packageName = '@personal-platform/library-demo-plugin'
const packageDirectory = fileURLToPath(new URL('../examples/readonly-plugin/', import.meta.url))
const permission = 'library-demo:read'
const discover = 'actions:discover'
const directoryPath = '/v1/actions'
const actionPath = `${directoryPath}/library-demo.count`

async function installPlugin(t) {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-standalone-plugin-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const npmFlags = ['--offline', '--ignore-scripts', '--cache', join(directory, 'npm-cache')]
  const packed = await run(npm, [...npmArgs, 'pack', '--json', '--pack-destination', directory, ...npmFlags], {
    cwd: packageDirectory,
  })
  const [{ filename }] = JSON.parse(packed.stdout)

  const manifest = join(directory, 'package.json')
  await writeFile(manifest, JSON.stringify({ name: 'cordiss-standalone-test', private: true }))
  await run(npm, [...npmArgs, 'install', join(directory, filename), '--no-audit', '--no-fund', ...npmFlags], {
    cwd: directory,
  })

  const entry = createRequire(manifest).resolve(packageName)
  assert.equal(entry, join(await realpath(directory), 'node_modules', packageName, 'index.js'))
  const { default: plugin } = await import(pathToFileURL(entry))
  return plugin
}

test('installs a standalone Cordis plugin and exposes its action only during authorized use', async t => {
  const plugin = await installPlugin(t)
  const host = await createHost()
  host.installActionRoutes()
  t.after(() => host.close())

  const identities = new Map([
    ['Bearer test-library-full-scope', { id: 'member', kind: 'user', credential: { kind: 'api-key' }, permissions: [discover, permission] }],
    ['Bearer test-library-count-scope', { id: 'member', kind: 'user', credential: { kind: 'api-key' }, permissions: [permission] }],
    ['Bearer test-library-discover-scope', { id: 'member', kind: 'user', credential: { kind: 'api-key' }, permissions: [discover] }],
  ])
  await host.context.use(ctx => {
    ctx.provide('platformAuthenticate', ({ request }) => identities.get(request.headers.authorization) ?? null)
    ctx.provide('platformAuthorize', ({ principal, permission: required, pluginId }) => {
      if (principal?.id !== 'member' || !principal.permissions.includes(required)) return false
      if (required === discover) return pluginId === undefined
      return pluginId === 'library-demo' && required === permission
    })
  })

  const { address, port } = await host.listen(0)
  assert.equal(address, '127.0.0.1')
  const request = (path, token, input) => {
    const headers = new Headers()
    if (token) headers.set('Authorization', `Bearer test-library-${token}-scope`)
    if (input === undefined) return fetch(`http://${address}:${port}${path}`, { headers })
    headers.set('Content-Type', 'application/json')
    return fetch(`http://${address}:${port}${path}`, {
      method: 'POST', headers, body: JSON.stringify({ input }),
    })
  }

  const anonymous = await request(directoryPath)
  assert.equal(anonymous.status, 401)
  assert.equal((await anonymous.json()).error, 'authentication_required')
  await assert.rejects(host.mountPlugin('library-demo', plugin, { fiction: -1 }), /Shelf count must be an integer/)
  assert.deepEqual(await (await request(directoryPath, 'full')).json(), { actions: [] })

  const unmount = await host.mountPlugin('library-demo', plugin, { fiction: 7 })
  const listed = await request(directoryPath, 'full')
  assert.equal(listed.status, 200)
  const { actions } = await listed.json()
  assert.equal(actions.length, 1)
  assert.equal(actions[0].id, 'library-demo.count')
  assert.equal(actions[0].readOnly, true)
  assert.deepEqual(actions[0].inputSchema.properties.shelf.enum, ['fiction', 'reference'])
  assert.deepEqual(await (await request(directoryPath, 'discover')).json(), { actions: [] })
  assert.equal((await request(directoryPath, 'count')).status, 403)

  const denied = await request(actionPath, 'discover', {})
  assert.equal(denied.status, 403)
  assert.equal((await denied.json()).error, 'forbidden')

  const malformed = await request(actionPath, 'full', { shelf: 'missing' })
  assert.equal(malformed.status, 400)
  assert.equal((await malformed.json()).error, 'invalid_input')

  const count = await request(actionPath, 'count', { shelf: 'fiction' })
  assert.equal(count.status, 200)
  assert.deepEqual(await count.json(), { result: { count: 7 } })
  assert.deepEqual(await (await request(actionPath, 'full', {})).json(), { result: { count: 8 } })

  await unmount()
  assert.deepEqual(await (await request(directoryPath, 'full')).json(), { actions: [] })
  assert.equal((await request(actionPath, 'full', {})).status, 404)
})
