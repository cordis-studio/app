export const docsHome = '/docs/'
export const workspaceDocsHome = '/app/docs/'
export const workspaceDocsPath = /^\/app\/docs(?:\/?|\/services\/[a-z0-9]+(?:-[a-z0-9]+)*(?:\/[a-zA-Z0-9][a-zA-Z0-9._-]*)*\/?)$/

export function serviceLinks(id) {
  return { html: `/docs/services/${id}/`, raw: `/docs/raw/${id}/` }
}

export function selectedDocument(services, pathname, searching) {
  const publicPath = pathname.replace(/^\/app(?=\/docs(?:\/|$))/, '')
  const [, , , id, ...segments] = publicPath.split('/')
  const filename = segments.join('/')
  const service = id ? services.find(item => item.id === id)
    : !searching ? services.find(item => item.id === 'platform') ?? services[0] : null
  const page = filename ? service?.pages.find(item => item.path === filename) : service?.pages[0]
  return { service, page, missing: Boolean(id && (!service || !page)) }
}
