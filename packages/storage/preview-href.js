export function trustedPreviewHref(value, origin, { allowGallery = false } = {}) {
  if (typeof value !== 'string') throw new TypeError('Invalid preview URL')
  const url = new URL(value, origin)
  const ordinary = ['/v1/plugins/host-files/preview', '/v1/plugins/external-storage/preview'].includes(url.pathname)
  const galleryPhoto = allowGallery && ['/v1/plugins/media/photo-content', '/v1/plugins/media/shared-photo-content'].includes(url.pathname) &&
    [...url.searchParams.keys()].length === 2 && url.searchParams.getAll('source').length === 1 && url.searchParams.getAll('id').length === 1 &&
    /^photo-[a-f0-9]{32}$/.test(url.searchParams.get('source') ?? '') && /^[A-Za-z0-9_-]{1,6000}$/.test(url.searchParams.get('id') ?? '')
  const personalPhoto = allowGallery && /^\/v1\/plugins\/media\/content\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(url.pathname) && !url.search
  if (url.origin !== origin || url.username || url.password || url.hash || !(ordinary || galleryPhoto || personalPhoto)) {
    throw new TypeError('Invalid preview URL')
  }
  return url.pathname + url.search
}
