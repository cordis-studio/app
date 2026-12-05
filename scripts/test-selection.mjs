import { readdirSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

// A file is the selection unit: an existing file may contain several cases.
export const p0Global = new Set([
  'test/application.test.js',
  'test/host.test.js',
  'test/test-selection.test.mjs',
  'plugins/identity/test/bootstrap.test.js',
])
export const p0 = new Set([...p0Global,
  'packages/plugin-sdk/test/manifest.test.mjs',
  'packages/storage/test/routes.test.js',
  'plugins/identity/test/access.test.js',
  'plugins/private-vault/test/crypto-availability.test.js',
  'test/device-composition.test.js',
  'test/media-playback.test.js',
  'test/model-gateway-plugin.test.js',
  'test/proxy-gateway.test.js',
])

// Routine browser checks for the module being changed. Other browser checks are P2.
const p1Browser = new Set([
  'scripts/verify-cloud-preview-browser.mjs',
  'scripts/verify-device-errors-browser.mjs',
  'scripts/verify-file-locations-browser.mjs',
  'scripts/verify-image-viewer-browser.mjs',
  'scripts/verify-key-routing-browser.mjs',
  'scripts/verify-media-pages-browser.mjs',
  'scripts/verify-overview-browser.mjs',
  'scripts/verify-passkey-browser.mjs',
  'scripts/verify-proxy-agent-settings.mjs',
  'scripts/verify-proxy-navigation.mjs',
  'scripts/verify-remote-workspace-browser.mjs',
  'scripts/verify-vault-secure-context.mjs',
  'scripts/verify-webdav-manager-browser.mjs',
  'plugins/model-services/browser-resource-pages.test.mjs',
  'plugins/model-services/browser.test.mjs',
])

const extended = /(?:^|[-/])(?:integration|e2e|real|live|preflight|migration|upgrade|concurrency|dual-origin|restart|offline|legacy|benchmark|stress)(?:[-./]|$)/i
const aliases = new Map([
  ['files', 'storage'], ['file', 'storage'], ['cloud', 'storage'],
  ['model-services', 'model'], ['proxy-services', 'proxy'],
  ['external-storage', 'storage'], ['private-vault', 'vault'],
  ['plugin-sdk', 'sdk'], ['ai-client', 'model'], ['media-subscriptions', 'media'],
])
const knownDirectories = new Map([
  ['storage', 'storage'], ['external-storage', 'storage'], ['file-checksum', 'storage'],
  ['private-vault', 'vault'], ['identity', 'identity'], ['device', 'device'],
  ['proxy-services', 'proxy'], ['model-services', 'model'], ['ai-client', 'model'],
  ['media', 'media'], ['media-subscriptions', 'media'], ['plugin-sdk', 'sdk'],
  ['action-protocol', 'host'], ['example', 'sdk'],
])

export function canonicalModule(name) {
  const value = name.trim().toLowerCase()
  if (!/^[a-z0-9][a-z0-9-]*$/.test(value)) throw new Error(`无效的模块名：${name}`)
  return aliases.get(value) ?? value
}

export function moduleFor(path) {
  const name = path.replaceAll('\\', '/').replace(/^\.\//, '')
  const parts = name.split('/')
  if (parts[0] === 'plugins' || parts[0] === 'packages') {
    return knownDirectories.get(parts[1]) ?? parts[1] ?? 'host'
  }
  if (parts[0] === 'examples') return 'sdk'
  const base = parts.at(-1).toLowerCase()
  if (/(?:private-vault|vault)/.test(base)) return 'vault'
  if (/(?:managed-model|model|fish|pixai|ai-actions)/.test(base)) return 'model'
  if (/(?:cloud|drive|webdav|file|trash|storage|download|remote-workspace|backup|transfer|image-viewer|special-roots)/.test(base)) return 'storage'
  if (/(?:proxy|private-egress|egress)/.test(base)) return 'proxy'
  if (/(?:device|docker|nas|xiaomi|colima|host-directory)/.test(base)) return 'device'
  if (/(?:media|playback)/.test(base)) return 'media'
  if (/(?:identity|account|credential|passkey|sso|oauth|session|key-routing|api-key|user-preferences)/.test(base)) return 'identity'
  if (/(?:sdk|standalone-plugin)/.test(base)) return 'sdk'
  return 'host'
}

export function kindFor(path, source = '') {
  if (p0.has(path)) return 'unit'
  return path.startsWith('scripts/verify-') || /(?:^|\/)fixture\/.*e2e/i.test(path) ||
    /(?:playwright(?:-core)?|\b(?:chromium|webkit|firefox)\.launch\b|\blaunchChrome\b)/.test(source)
    ? 'browser' : 'unit'
}

export function priorityFor(path, kind = kindFor(path)) {
  if (p0.has(path)) return 'p0'
  if (kind === 'browser') return p1Browser.has(path) ? 'p1' : 'p2'
  return extended.test(path) ? 'p2' : 'p1'
}

export function isUiChange(path) {
  const name = path.replaceAll('\\', '/')
  return name.startsWith('web/') || name.startsWith('scripts/verify-') ||
    /(?:^|\/)(?:browser|ui)(?:[-./]|$)/i.test(name) || /\.(?:jsx|tsx|css|scss)$/.test(name)
}

export function isCodeChange(path) {
  return !path.startsWith('docs/') && !/\.md$/i.test(path)
}

function relatedToChange(testPath, change, kind) {
  if (isUiChange(change)) {
    return kind === 'browser' || /(?:browser|ui|view|navigation|labels)/i.test(testPath)
  }
  const base = change.split('/').at(-1).replace(/\.[^.]+$/, '').toLowerCase()
  // Entry points and shared configuration can affect the whole module.
  if (/^(?:actions?|application|host|index|server|main|routes|runtime|database|configuration|package)$/.test(base)) return true
  const common = new Set(['proxy', 'model', 'identity', 'device', 'storage', 'plugin', 'service', 'services', 'src'])
  const tokens = base.split(/[^a-z0-9]+/).filter(token => token.length > 2 && !common.has(token))
    .map(token => token.length > 4 && token.endsWith('s') ? token.slice(0, -1) : token)
  if (tokens.some(token => token === 'google' || token === 'drive')) tokens.push('cloud', 'external-storage')
  if (tokens.some(token => ['image', 'thumbnail', 'cache'].includes(token))) tokens.push('preview', 'thumbnail', 'cache')
  if (tokens.some(token => token.startsWith('subscription'))) tokens.push('subscription', 'source')
  return !tokens.length || tokens.some(token => testPath.toLowerCase().includes(token))
}

export function discoverTests(root) {
  const result = []
  const ignored = new Set(['node_modules', 'dist', 'data', 'work', '.git', 'coverage'])
  function visit(directory) {
    let entries
    try { entries = readdirSync(join(root, directory), { withFileTypes: true }) }
    catch (error) { if (error.code === 'ENOENT') return; throw error }
    for (const entry of entries) {
      const child = join(directory, entry.name)
      if (entry.isDirectory()) {
        if (!ignored.has(entry.name) && !entry.name.startsWith('dist-')) visit(child)
      } else if (entry.isFile()) {
        const path = relative(root, join(root, child)).split(sep).join('/')
        if (/\.(?:test|spec)\.(?:js|mjs|cjs)$/.test(path) ||
            /^scripts\/verify-.*\.mjs$/.test(path) ||
            /^packages\/plugin-sdk\/test\/fixture\/(?:browser|hmr)-e2e\.mjs$/.test(path)) result.push(path)
      }
    }
  }
  for (const directory of ['test', 'scripts', 'packages', 'plugins']) visit(directory)
  return result.sort()
}

export function selectTests({ tests, kinds = {}, changed = [], modules = [], tier = 'p1', kind = 'unit', full = false, ifUiChanged = false }) {
  const levels = { p0: 0, p1: 1, p2: 2 }
  if (!(tier in levels)) throw new Error(`无效的优先级：${tier}`)
  if (!['unit', 'browser', 'all'].includes(kind)) throw new Error(`无效的测试类型：${kind}`)
  const normalized = changed.map(path => path.replaceAll('\\', '/').replace(/^\.\//, ''))
  const explicitScopes = new Set(modules.map(canonicalModule))
  const scopes = new Set(explicitScopes)
  for (const path of normalized) if (isCodeChange(path)) scopes.add(moduleFor(path))
  const direct = new Set(normalized)
  const browserAllowed = !ifUiChanged || full || normalized.some(isUiChange)
  const selected = tests.filter(path => {
    const type = kinds[path] ?? kindFor(path)
    if (kind !== 'all' && type !== kind) return false
    if (type === 'browser' && !browserAllowed) return false
    if (full) return true
    if (type === 'unit' && p0Global.has(path)) return true
    if (direct.has(path)) return tier !== 'p0' || priorityFor(path, type) === 'p0'
    const scope = moduleFor(path)
    if (levels[priorityFor(path, type)] > levels[tier]) return false
    if (explicitScopes.has(scope)) return true
    if (p0.has(path) && normalized.some(change => isCodeChange(change) && !isUiChange(change) &&
      !tests.includes(change) && moduleFor(change) === scope)) return true
    return normalized.some(change => isCodeChange(change) && !tests.includes(change) &&
      moduleFor(change) === scope && relatedToChange(path, change, type))
  })
  const unmatched = full || !browserAllowed ? [] : normalized.filter(change => isCodeChange(change) &&
    !tests.includes(change) && !selected.some(path => !p0Global.has(path) && moduleFor(path) === moduleFor(change) &&
      relatedToChange(path, change, kinds[path] ?? kindFor(path))))
  return { tier, kind, full, modules: [...scopes].sort(), changed: normalized, unmatched, tests: selected }
}
