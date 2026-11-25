// The saved manager source ID remains authoritative if the source's managed
// marker is unexpectedly missing or malformed during an interrupted migration.
export function isManagedUpstream(source, root) {
  return source?.managed === true || typeof root?.managedProxy?.sourceId === 'string' && source?.id === root.managedProxy.sourceId
}

// Managed upstreams must never fall back to the general-purpose network fetcher.
export function createUpstreamFetch(fetcher, managed, read) {
  return function fetchUpstream(source, url, init) {
    if (!source || typeof source !== 'object') throw new Error('upstream_unavailable')
    if (isManagedUpstream(source, typeof read === 'function' ? read() : undefined)) {
      if (!managed || typeof managed.fetchFor !== 'function') throw new Error('managed_proxy_unavailable')
      return managed.fetchFor(source, url, init)
    }
    return fetcher(url, init)
  }
}
