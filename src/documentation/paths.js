export const docsHome = '/docs/'
export const agentDirectory = '/docs/ai/'
export const agentIndex = agentDirectory + 'index.json'
export const workspaceDocsHome = '/app/docs/'
export const workspaceDocsPath = /^\/app\/docs(?:\/?|\/services\/[a-z0-9]+(?:-[a-z0-9]+)*(?:\/[a-zA-Z0-9][a-zA-Z0-9._-]*)*\/?)$/

export function serviceLinks(id) {
  return { html: `/docs/services/${id}/`, raw: `/docs/raw/${id}/` }
}

export function pageAudience(page) {
  return page.audience ?? (page.path.split('/').at(-1) === 'SKILL.md' ? 'agent' : 'human')
}

export function forAudience(services, audience) {
  return services.flatMap(service => {
    const pages = service.pages.filter(page => pageAudience(page) === audience)
    return pages.length ? [{ ...service, pages }] : []
  })
}

export function readerHref(base, audience, query = '') {
  const params = new URLSearchParams()
  if (audience === 'agent') params.set('audience', 'agent')
  if (query) params.set('q', query)
  return params.size ? base + '?' + params : base
}

export function publicationLinks(service, page, audience) {
  const agent = audience === 'agent'
  const directory = agent ? agentDirectory : '/docs/raw/'
  const index = agent ? agentIndex : '/docs/index.json'
  let raw = directory
  if (page) raw = serviceLinks(service.id).raw + page.path
  else if (service?.pages.some(item => pageAudience(item) === audience)) raw = directory + service.id + '/'
  return { raw, directory, index }
}

export function documentationView(allServices, pathname, requestedAudience, searching) {
  const publicPath = pathname.replace(/^\/app(?=\/docs(?:\/|$))/, '')
  const [, , , id, ...segments] = publicPath.split('/')
  const filename = segments.join('/')
  const scope = id ? allServices.find(item => item.id === id) : undefined
  const linked = filename ? scope?.pages.find(item => item.path === filename) : undefined
  const audience = linked ? pageAudience(linked) : requestedAudience === 'agent' ? 'agent' : 'human'
  const services = forAudience(allServices, audience)
  const service = id ? services.find(item => item.id === id)
    : !searching ? services.find(item => item.id === 'platform') ?? services[0] : null
  const page = filename ? linked : service?.pages[0]
  return { services, audience, scope, selected: { service, page, missing: Boolean(id && (!scope || (filename && !linked))) } }
}
