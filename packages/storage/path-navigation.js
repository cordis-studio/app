const maxDepth = 32
const maxPathBytes = 4096

export class PathNavigationError extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}

function escapeName(name) {
  if (name === '.' || name === '..') return name.replaceAll('.', '%2E')
  return name.replaceAll('%', '%25').replaceAll('/', '%2F')
}

function unescapeName(name) {
  if (/^%2e(?:%2e)?$/i.test(name)) return name.replace(/%2e/gi, '.')
  return name.replace(/%25|%2f/gi, part => part.toLowerCase() === '%25' ? '%' : '/')
}

export function pathParts(value, current = [], { escapeNames = false } = {}) {
  if (typeof value === 'string' && !value.trim()) throw new PathNavigationError('pathEmpty')
  if (typeof value !== 'string' || value.includes('\0') ||
      new TextEncoder().encode(value).length > maxPathBytes || !Array.isArray(current)) {
    throw new PathNavigationError('pathInvalid')
  }
  const parts = value.startsWith('/') ? [] : current.map(entry => escapeNames ? escapeName(entry.name) : entry.name)
  for (const segment of value.split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') {
      if (!parts.length) throw new PathNavigationError('pathOutside')
      parts.pop()
    } else {
      parts.push(segment)
    }
    if (parts.length > maxDepth) throw new PathNavigationError('pathInvalid')
  }
  return escapeNames ? parts.map(unescapeName) : parts
}

export function displayPath(trail, { escapeNames = false } = {}) {
  return '/' + trail.map(entry => escapeNames ? escapeName(entry.name) : entry.name).join('/')
}

export async function resolvePath(parts, list, signal, current = []) {
  const trail = []
  for (const [index, name] of parts.entries()) {
    signal.throwIfAborted()
    const entries = await list(trail.at(-1)?.id, signal, name)
    signal.throwIfAborted()
    const matches = entries.filter(item => item.kind === 'directory' && item.name === name && typeof item.id === 'string' && item.id)
    if (!matches.length) throw new PathNavigationError('pathMissing')
    const sameParent = trail.every((item, i) => item.id === current[i]?.id)
    const entry = matches.length === 1 ? matches[0] :
      sameParent && current[index]?.name === name ? matches.find(item => item.id === current[index].id) : undefined
    if (!entry) throw new PathNavigationError('pathAmbiguous')
    trail.push(entry)
  }
  await list(trail.at(-1)?.id, signal)
  signal.throwIfAborted()
  return trail
}
