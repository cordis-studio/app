import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { administratorPermissions, readConfiguration } from '../src/configuration.js'

const { values } = parseArgs({ options: { username: { type: 'string' }, help: { type: 'boolean' } } })
if (values.help || !values.username) {
  console.log('Usage: npm run account:init -- --username <username>')
  process.exitCode = values.help ? 0 : 2
} else {
  const { dataDirectory } = await readConfiguration()
  const child = spawn(process.execPath, [
    fileURLToPath(new URL('../plugins/identity/bin/init.js', import.meta.url)),
    '--database', join(dataDirectory, 'identity', 'identity.sqlite'),
    '--username', values.username,
    ...administratorPermissions.flatMap(permission => ['--permission', permission]),
  ], { stdio: 'inherit' })
  const [code] = await once(child, 'exit')
  process.exitCode = code ?? 1
}
