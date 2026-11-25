import { parseArgs } from 'node:util'
import { createApiClient, isActionId } from './client.mjs'
import { baseCliOptions, resolveCliSettings } from './cli-config.mjs'
import { CliError, formatCliError } from './cli-errors.mjs'
import { readActionInput } from './cli-input.mjs'
import { modelGatewayHelp } from './model-gateway-help.mjs'

const help = `Usage
  cordiss status
  cordiss hello
  cordiss model-gateway help
  cordiss actions list
  cordiss actions run <action-id> [--input-file PATH | --input-stdin]

Options
  --base-url URL     CordisS origin (default http://127.0.0.1:3000)
  --config PATH     Private local JSON config with an optional baseUrl
  --allow-remote    Permit a remote HTTPS origin for this invocation
  --api-key-stdin   Read the API key from piped stdin for an actions command
  --input-file PATH Read action input as a JSON object from a file
  --input-stdin     Read action input as a JSON object from piped stdin
  -h, --help        Show this help

Configuration
  Options override CORDISS_BASE_URL and CORDISS_CONFIG, then local defaults.
  The default config is $XDG_CONFIG_HOME/cordiss/cli.json or
  ~/.config/cordiss/cli.json. Keep the file private (such as mode 0600).
  Actions use CORDISS_API_KEY unless --api-key-stdin is set. Only one option
  may read stdin. Action input defaults to an empty JSON object.
  model-gateway help prints offline JSON guidance; it does not read a key,
  connect to a server, or accept connection options.

Exit codes
  0 success, 1 internal error, 2 usage/config/input, 3 access,
  4 server/response error, 5 connection/timeout.
  Commands emit one JSON line to stdout on success or to stderr on failure.
`

function parseCli(args) {
  let parsed
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        ...baseCliOptions,
        'api-key-stdin': { type: 'boolean' },
        'input-file': { type: 'string' },
        'input-stdin': { type: 'boolean' },
      },
    })
  } catch {
    throw new CliError('Invalid command options. Run cordiss --help for usage.')
  }

  const { values, positionals } = parsed
  if (values.help) return { help: true }
  const [command, verb, actionId] = positionals
  const publicCommand = ['status', 'hello'].includes(command) && positionals.length === 1
  const modelHelp = command === 'model-gateway' && verb === 'help' && positionals.length === 2
  const list = command === 'actions' && verb === 'list' && positionals.length === 2
  const run = command === 'actions' && verb === 'run' && positionals.length === 3
  if (!publicCommand && !list && !run && !modelHelp) throw new CliError('Invalid command. Run cordiss --help for usage.')
  if (modelHelp && Object.keys(values).length) throw new CliError('model-gateway help does not accept options.')
  if (values['api-key-stdin'] && publicCommand) {
    throw new CliError('--api-key-stdin is available on actions commands.')
  }
  const inputFile = values['input-file'] !== undefined
  if ((inputFile || values['input-stdin']) && !run) {
    throw new CliError('Input options require actions run.')
  }
  if (values['input-stdin'] && (inputFile || values['api-key-stdin'])) {
    throw new CliError('--input-stdin cannot be combined with --api-key-stdin or --input-file.')
  }
  if (run && !isActionId(actionId)) {
    throw new CliError('Action ID must be in the form plugin-id.action-name.', { code: 'invalid_input' })
  }
  return { values, command, list, run, publicCommand, actionId, modelHelp }
}

export async function runCli({
  args = process.argv.slice(2), env = process.env, stdin = process.stdin,
  stdout = process.stdout, stderr = process.stderr,
} = {}) {
  try {
    const parsed = parseCli(args)
    if (parsed.help) {
      stdout.write(help)
      return 0
    }
    if (parsed.modelHelp) {
      stdout.write(`${JSON.stringify({ ok: true, data: modelGatewayHelp })}\n`)
      return 0
    }
    const { values, command, list, run, publicCommand, actionId } = parsed
    const settings = await resolveCliSettings({ values, env, stdin, credentials: !publicCommand })
    const client = createApiClient(settings)
    let data
    if (run) {
      const input = await readActionInput(values, stdin)
      data = await client.executeAction(actionId, input)
    } else if (list) {
      data = await client.listActions()
    } else {
      data = command === 'status' ? await client.status() : await client.hello()
    }
    stdout.write(`${JSON.stringify({ ok: true, data })}\n`)
    return 0
  } catch (error) {
    const { exitCode, payload } = formatCliError(error)
    stderr.write(`${JSON.stringify(payload)}\n`)
    return exitCode
  }
}
