import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { isLoopback, parseBaseUrl } from './client.mjs'
import { CliError } from './cli-errors.mjs'
import { readLocalFile, readPipedInput } from './cli-input.mjs'

export const baseCliOptions = {
  help: { type: 'boolean', short: 'h' },
  'base-url': { type: 'string' },
  config: { type: 'string' },
  'allow-remote': { type: 'boolean' },
}

async function loadConfig(values, env) {
  const explicitPath = values.config ?? env.CORDISS_CONFIG
  if (explicitPath === undefined && (values['base-url'] !== undefined || env.CORDISS_BASE_URL !== undefined)) {
    return {}
  }
  const configHome = env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME)
    ? env.XDG_CONFIG_HOME
    : join(homedir(), '.config')
  const path = explicitPath ?? join(configHome, 'cordiss', 'cli.json')
  const error = new CliError('Use an owned, private regular JSON file with an optional baseUrl string, or set the URL directly.', {
    code: 'invalid_config',
  })
  const text = await readLocalFile(path, 16 * 1024, error, { privateConfig: true })
  if (text === undefined && explicitPath === undefined) return {}

  let config
  try {
    config = JSON.parse(text)
  } catch {
    throw error
  }
  if (config === null || Array.isArray(config) || typeof config !== 'object' ||
      Object.keys(config).some(key => key !== 'baseUrl') ||
      (Object.hasOwn(config, 'baseUrl') && typeof config.baseUrl !== 'string')) {
    throw error
  }
  return config
}

export async function resolveCliSettings({ values, env = process.env, stdin = process.stdin, credentials }) {
  const config = await loadConfig(values, env)
  const baseUrl = parseBaseUrl(values['base-url'] ?? env.CORDISS_BASE_URL ?? config.baseUrl ?? 'http://127.0.0.1:3000')
  if (!isLoopback(baseUrl) && !values['allow-remote']) {
    throw new CliError('A remote server requires an HTTPS URL and --allow-remote.', {
      code: 'remote_not_allowed',
    })
  }
  if (!credentials) return { baseUrl: baseUrl.href }

  let apiKey = env.CORDISS_API_KEY
  if (values['api-key-stdin']) {
    const error = new CliError('Pipe one API key through stdin (up to 4 KiB).', { code: 'invalid_config' })
    apiKey = (await readPipedInput(stdin, 4 * 1024 + 2, error)).replace(/\r?\n$/, '')
  }
  if (!apiKey) {
    throw new CliError('Set CORDISS_API_KEY to authenticate with CordisS.', {
      code: 'authentication_required',
      exitCode: 3,
    })
  }
  return { baseUrl: baseUrl.href, apiKey }
}
