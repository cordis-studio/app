export const mediaRoot = '/app/plugins/media-subscriptions'
const sourcePattern = /^(?:s-[a-f0-9-]{36}|legacy-feed)$/

export function readMediaView(search = '') {
  const params = new URLSearchParams(search)
  const candidate = params.get('media-source') ?? 'all'
  const rawPage = params.get('media-page')
  const parsedPage = rawPage && /^[1-9]\d{0,5}$/.test(rawPage) ? Number(rawPage) : 1
  return { sourceId: candidate === 'all' || sourcePattern.test(candidate) ? candidate : 'all',
    page: Number.isSafeInteger(parsedPage) && parsedPage <= 100000 ? parsedPage : 1 }
}

export function writeMediaView(href, changes) {
  const url = new URL(href)
  if (Object.hasOwn(changes, 'sourceId')) {
    const value = changes.sourceId
    if (value === 'all') url.searchParams.delete('media-source')
    else if (sourcePattern.test(value)) url.searchParams.set('media-source', value)
    else throw new TypeError('Invalid media source')
  }
  if (Object.hasOwn(changes, 'page')) {
    const value = changes.page
    if (!Number.isSafeInteger(value) || value < 1 || value > 100000) throw new TypeError('Invalid media page')
    if (value === 1) url.searchParams.delete('media-page')
    else url.searchParams.set('media-page', String(value))
  }
  if (Object.hasOwn(changes, 'query')) {
    if (changes.query) url.searchParams.set('q', changes.query)
    else url.searchParams.delete('q')
  }
  return url.pathname + url.search + url.hash
}

export function mediaEditorHref(href, source) {
  const url = new URL(href)
  url.pathname = mediaRoot + (source ? '/sources/edit' : '/sources/new')
  if (source) {
    if (!sourcePattern.test(source) || source === 'legacy-feed') throw new TypeError('Invalid editable source')
    url.searchParams.set('media-edit', source)
  } else url.searchParams.delete('media-edit')
  return url.pathname + url.search + url.hash
}

export function mediaListHref(href) {
  const url = new URL(href)
  url.pathname = mediaRoot
  url.searchParams.delete('media-edit')
  return url.pathname + url.search + url.hash
}
