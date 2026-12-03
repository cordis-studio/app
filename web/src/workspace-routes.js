import { workspaceDocsPath } from '../../src/documentation/paths.js'

const legacyRoute = /^#(?:overview|settings(?:\/[a-z0-9-]+)*|plugins(?:\/[a-z0-9-]+)*|\/[a-z0-9-]+(?:\/[a-z0-9-]+)*)$/i
const workspaceRoute = /^\/(?:overview|settings(?:\/[a-z0-9-]+)*|plugins(?:\/[a-z0-9-]+)*|app\/plugins(?:\/[a-z0-9-]+)*|inbox(?:\/[a-z0-9-]+)*|profile\/[a-f0-9-]+)$/i
const storagePath = /^\/app\/plugins\/storage\/(?:users\/[a-z0-9][a-z0-9._-]{0,127}|filesystem|remote\/[a-z][a-z0-9-]{0,39})(?:\/[^/?#]+)*$/i
const personalCredentialPath = /^\/app\/plugins\/identity\/me\/credentials\/(?!(?:identity|model-services|proxy-services|platform|cordiss)\.)(?=[a-z0-9-]{1,63}\.)[a-z0-9]+(?:-[a-z0-9]+)*\.(?=[a-z0-9-]{1,63}\/)[a-z0-9]+(?:-[a-z0-9]+)*\/[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
const personalCredentialListHash = '#/app/plugins/identity/me?tab=credentials'

export function legacyRoutePath(hash) {
  if (hash === personalCredentialListHash || /^#\/app\/plugins\/storage\/media\?[^#]*$/i.test(hash ?? '')) return hash.slice(1)
  if (typeof hash === 'string' && hash.startsWith('#') && personalCredentialPath.test(hash.slice(1))) return hash.slice(1)
  if (!legacyRoute.test(hash ?? '')) return undefined
  const path = hash.slice(1)
  return path.startsWith('/') ? path : '/' + path
}

export function workspaceLegacyHash(pathname) {
  if (!pathname || pathname === '/') return '#overview'
  return /^\/(?:overview|settings|plugins)(?:\/|$)/.test(pathname) ? '#' + pathname.slice(1) : '#' + pathname
}

export function isWorkspacePath(pathname) {
  return pathname === '/' || workspaceRoute.test(pathname) || storagePath.test(pathname) ||
    personalCredentialPath.test(pathname) || workspaceDocsPath.test(pathname)
}

function appendSearch(route, search) {
  const separator = route.indexOf('?')
  if (!search || separator < 0) return route + search
  const combined = new URLSearchParams(search)
  for (const [name, value] of new URLSearchParams(route.slice(separator + 1))) combined.set(name, value)
  return `${route.slice(0, separator)}?${combined}`
}

// Existing plugins and saved links may still supply hash routes. Render and
// navigate them as real paths while retaining explicit query parameters.
export function workspaceHref(href) {
  if (typeof href !== 'string') return href
  const direct = legacyRoutePath(href)
  if (direct) return direct
  if (typeof window === 'undefined') return href
  try {
    const target = new URL(href, window.location.href)
    const path = target.origin === window.location.origin && legacyRoutePath(target.hash)
    return path ? appendSearch(path, target.search) : href
  } catch { return href }
}

export function canonicalizeWorkspaceLocation() {
  const { pathname, search, hash } = window.location
  const path = legacyRoutePath(hash)
  if (path) window.history.replaceState(window.history.state, '', appendSearch(path, search))
  else if (pathname === '/') window.history.replaceState(window.history.state, '', '/overview' + search + hash)
}
