import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { CodeXml, Files, ListTree, PanelLeft } from 'lucide-react'
import { renderArticle } from './article.js'
import { agentDirectory, agentIndex, docsHome, documentationView, pageAudience, publicationLinks, readerHref, serviceLinks } from './paths.js'
import { AudienceSwitch, documentationLabels, DocumentResults, DocumentSearch, DocumentTree } from './tree.js'

const collator = new Intl.Collator('zh-CN', { numeric: true })

function plainLabel(text) {
  return text.replace(/([\\[\]`*_<>])/g, '\\$1')
}

export function pageKind(path) {
  if (path.split('/').at(-1) === 'SKILL.md') return 'skill'
  return path.endsWith('.json') ? 'json' : path.endsWith('.md') ? 'markdown' : 'text'
}

function kindLabel(path) {
  return { skill: 'Skill', markdown: '文档', json: 'JSON', text: '纯文本' }[pageKind(path)]
}

export function sortServices(services) {
  return services.slice().sort((a, b) => {
    if (a.id === 'platform') return -1
    if (b.id === 'platform') return 1
    return collator.compare(a.title, b.title) || a.id.localeCompare(b.id)
  })
}

export function describe(service, origin = '', agentOnly = false) {
  const base = serviceLinks(service.id)
  const preview = agentOnly || !service.pages.some(page => pageAudience(page) === 'human') ? 'agent' : 'human'
  return { id: service.id, title: service.title, source: service.source === 'builtin' ? 'builtin' : 'plugin', ...(service.version && { version: service.version }),
    html: origin + readerHref(base.html, preview),
    raw: origin + (agentOnly ? agentDirectory + service.id + '/' : base.raw),
    pages: service.pages.map(page => ({ path: page.path, title: page.title, kind: pageKind(page.path), audience: pageAudience(page),
      html: origin + base.html + page.path, raw: origin + base.raw + page.path })) }
}

export function rawDirectory(services, origin, { single = false, agentOnly = false } = {}) {
  const lines = single ? [] : [
    agentOnly ? '# CordisS AI 文档和 Skill' : '# CordisS 服务文档', '',
    `[JSON 索引](${origin}${agentOnly ? agentIndex : '/docs/index.json'})`, '',
  ]
  if (!single && !agentOnly) lines.push(`[AI 文档和 Skill 目录](${origin}${agentDirectory})`, '')
  for (const service of services) {
    const { title, raw, pages } = describe(service, origin, agentOnly)
    lines.push(single ? '# ' + plainLabel(title) : `## [${plainLabel(title)}](${raw})`, '')
    for (const page of pages) lines.push(`- [${plainLabel(page.title)}](${page.raw}) · ${kindLabel(page.path)}`)
    lines.push('')
  }
  return lines.join('\n') + '\n'
}

export function filterDocumentation(services, query) {
  const term = query.trim().toLowerCase()
  if (!term) return services
  const contains = value => value.toLowerCase().includes(term)
  return services.flatMap(service => {
    if (contains(service.title) || contains(service.id)) return [service]
    const pages = service.pages.filter(page => [page.path, page.title, page.content].some(contains))
    return pages.length ? [{ ...service, pages }] : []
  })
}

export const openWorkspaceScript = "location.replace('/app'+location.pathname+location.search+location.hash)"

export function renderSite(services, service, page, query, inWorkspace = false, requestedAudience) {
  const labels = documentationLabels()
  const base = service && serviceLinks(service.id)
  const path = base ? base.html + (page?.path ?? '') : docsHome
  const view = documentationView(services, path, requestedAudience, Boolean(query))
  const { selected, audience } = view
  const catalog = filterDocumentation(view.services, query).map(s => describe(s))
  const isAgent = audience === 'agent'
  const { raw, directory: directoryLink, index: indexLink } = publicationLinks(service, page, audience)
  const title = selected.page?.title || (query ? labels.results : labels.title)
  const currentRaw = selected.page && serviceLinks(selected.service.id).raw + selected.page.path
  const icon = (Icon, size = 18) => h(Icon, { size, strokeWidth: 1.75, 'aria-hidden': true })
  const action = (href, label, Icon, caption) => h('a', { href, 'aria-label': label, title: label, className: caption ? 'doc-action docs-labeled-action' : 'doc-action' }, icon(Icon), caption)
  const tree = h('nav', { className: 'docs-directory', id: 'docs-public-directory', 'aria-label': labels.tree },
    h(AudienceSwitch, { audience, scope: view.scope, pathname: path, query, labels }),
    h(DocumentSearch, { query, audience, labels }), h(DocumentTree, { services: catalog, selected, query, labels }))
  const crumbs = h('nav', { className: 'doc-public-crumbs', 'aria-label': '页面路径' },
    h('a', { href: readerHref(docsHome, audience) }, labels.title),
    selected.service && h('a', { href: readerHref(serviceLinks(selected.service.id).html, audience) }, selected.service.title),
    h('span', { 'aria-current': 'page' }, title))
  const content = query ? h(DocumentResults, { services: catalog, labels }) : selected.page
    ? h('article', { className: 'docs-article', dangerouslySetInnerHTML: { __html: renderArticle(selected.service.id, selected.page) } })
    : h('p', { role: 'status' }, labels.empty)
  const document = h('html', { lang: 'zh-CN' },
    h('head', null,
      h('meta', { charSet: 'utf-8' }),
      h('meta', { name: 'viewport', content: 'width=device-width, initial-scale=1, viewport-fit=cover' }),
      h('title', null, (page?.title || service?.title || labels.title) + ' · CordisS'),
      h('link', { rel: 'icon', href: '/icons/cordiss-mark-32.png' }),
      h('link', { rel: 'stylesheet', href: '/docs/site.css' }),
      inWorkspace && h('script', null, openWorkspaceScript),
      h('link', { rel: 'alternate', type: page?.path.endsWith('.json') ? 'application/json' : 'text/plain', href: raw }),
      h('link', { rel: 'index', type: 'application/json', href: indexLink })),
    h('body', { className: 'doc-public' },
      h('a', { className: 'doc-skip', href: '#content' }, '跳到正文'),
      h('aside', { className: 'doc-public-sidebar' },
        h('a', { className: 'doc-public-brand', href: docsHome }, h('img', { src: '/icons/cordiss-mark-32.png', width: 26, height: 26, alt: '' }), 'CordisS'),
        h('input', { className: 'doc-menu-state', type: 'checkbox', id: 'doc-menu', 'aria-label': labels.tree, 'aria-controls': 'docs-public-directory' }),
        h('label', { className: 'doc-menu-button', htmlFor: 'doc-menu' }, icon(PanelLeft), labels.tree), tree),
      h('header', { className: 'doc-public-toolbar' }, crumbs,
        h('div', { className: 'doc-actions' },
          currentRaw && action(currentRaw, labels.raw, Files),
          action(directoryLink, isAgent ? labels.agentDirectory : labels.rawIndex, ListTree, isAgent && labels.agentSource),
          action(indexLink, labels.json, CodeXml))),
      h('main', { id: 'content', tabIndex: -1 }, content)))
  return '<!doctype html>\n' + renderToStaticMarkup(document)
}
