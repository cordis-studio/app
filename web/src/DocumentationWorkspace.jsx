import React, { useCallback, useEffect, useRef } from 'react'
import { CodeXml, Files, ListTree } from 'lucide-react'
import { documentationView, publicationLinks, readerHref, serviceLinks, workspaceDocsHome, workspaceDocsPath } from '../../src/documentation/paths.js'
import { AudienceSwitch, DocumentResults, DocumentSearch, DocumentTree, documentationLabels } from '../../src/documentation/tree.js'
import { useTranslation } from './i18n.js'
import { useRevalidatedResource } from './use-revalidated-resource.js'
import { isWorkspacePath } from './workspace-routes.js'
import { Button } from './components/ui/button.jsx'
import '../../src/documentation/reader.css'

async function getPublicResource(path, signal) {
  const response = await fetch(path, { credentials: 'omit', redirect: 'error', signal })
  if (!response.ok) throw new Error('documentation_unavailable')
  return response
}

export function useDocumentation(navigation) {
  const { t, locale } = useTranslation()
  const active = workspaceDocsPath.test(navigation.pathname)
  const home = navigation.pathname.replace(/\/$/, '') === '/app/docs'
  const params = new URLSearchParams(navigation.search)
  const query = home ? (params.get('q') ?? '').trim().slice(0, 200) : ''
  const read = useCallback(async signal => {
    const response = await getPublicResource('/docs/index.json' + (query ? '?' + new URLSearchParams({ q: query }) : ''), signal)
    return (await response.json()).services
  }, [query])
  const { state, refresh } = useRevalidatedResource(active ? read : null, 60_000, { keepLastValue: true })
  const view = documentationView(state.value ?? [], navigation.pathname, params.get('audience'), Boolean(query))
  return { active, ...view, state, refresh, query,
    labels: documentationLabels(locale), loading: t('status.loading') }
}

export function PublicDocumentationRedirect({ pathname, search, hash }) {
  useEffect(() => {
    window.location.replace(pathname.slice(4) + search + hash)
  }, [pathname, search, hash])
  return null
}

export function DocumentationDirectory({ docs, navigation, onNavigate, onChoose }) {
  const { labels, selected, services, audience, scope, query } = docs
  const tree = useRef(null)
  useEffect(() => {
    const current = tree.current?.querySelector('a[aria-current="page"]')
    for (let branch = current?.closest('details'); branch; branch = branch.parentElement?.closest('details')) branch.open = true
  }, [selected.service?.id, selected.page?.path])
  return <div className="docs-directory" ref={tree}>
    <AudienceSwitch audience={audience} scope={scope} pathname={navigation.pathname} query={query} labels={labels} workspace onNavigate={navigation.follow} />
    <DocumentSearch query={query} audience={audience} labels={labels} workspace onSearch={q => {
      navigation.navigate(readerHref(workspaceDocsHome, audience, q))
      onChoose()
    }} />
    <DocumentTree services={services} selected={selected} query={query} labels={labels} workspace onNavigate={onNavigate} />
  </div>
}

export function DocumentationTools({ docs }) {
  const { selected: { service, page }, audience, labels } = docs
  const { raw, directory, index } = publicationLinks(service, page, audience)
  const isAgent = audience === 'agent'
  const action = (href, label, Icon, caption) => <Button asChild variant="ghost" size={caption ? 'sm' : 'icon'} className={caption ? 'docs-labeled-action' : 'toolbar-button'}>
    <a href={href} target="_blank" rel="noopener" title={label} aria-label={label}><Icon aria-hidden="true" size={20} strokeWidth={1.8} />{caption}</a>
  </Button>
  return <>{page && action(raw, labels.raw, Files)}{action(directory, isAgent ? labels.agentDirectory : labels.rawIndex, ListTree, isAgent && labels.agentSource)}{action(index, labels.json, CodeXml)}</>
}

export function DocumentationReader({ docs, navigation, onNavigate }) {
  const { selected: { service, page, missing }, query, labels } = docs
  const raw = page && serviceLinks(service.id).raw + page.path
  const read = useCallback(async signal => {
    const [renderer, response] = await Promise.all([import('../../src/documentation/article.js'), getPublicResource(raw, signal)])
    return renderer.renderArticle(service.id, { path: page.path, title: page.title, content: await response.text() })
  }, [raw, service?.id, page?.path, page?.title])
  const { state, refresh } = useRevalidatedResource(raw ? read : null, 60_000)
  const article = useRef(null)
  useEffect(() => {
    if (state.value && window.location.hash.length > 1) {
      let id
      try { id = decodeURIComponent(window.location.hash.slice(1)) } catch { return }
      const target = document.getElementById(id)
      if (article.current?.contains(target)) target.scrollIntoView({ block: 'start' })
    }
  }, [raw, state.value])

  function followArticleLink(event) {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.shiftKey || event.metaKey || event.altKey) return
    const anchor = event.target.closest('a[href]')
    if (!anchor || anchor.target && anchor.target !== '_self' || anchor.hasAttribute('download')) return
    if (anchor.getAttribute('href').startsWith('#')) return
    const url = new URL(anchor.href)
    if (url.origin !== window.location.origin) return
    const path = workspaceDocsPath.test('/app' + url.pathname) ? '/app' + url.pathname : url.pathname
    if (!isWorkspacePath(path)) return
    event.preventDefault()
    navigation.navigate(path + url.search + url.hash)
  }

  if (docs.state.phase === 'loading') return <p role="status">{docs.loading}</p>
  const directoryUnavailable = docs.state.phase === 'unavailable' && !docs.state.value
  if (directoryUnavailable || missing || state.phase === 'unavailable') {
    return <div className="docs-feedback" role="status">{labels.missing} <Button variant="ghost" onClick={() => { docs.refresh(); refresh() }}>{labels.retry}</Button></div>
  }
  if (query) return <DocumentResults services={docs.services} labels={labels} workspace onNavigate={onNavigate} />
  if (!raw) return <p role="status">{labels.empty}</p>
  if (!state.value) return <p role="status">{docs.loading}</p>
  // Only the shared Markdown renderer supplies markup (HTML in the raw file is escaped).
  return <article ref={article} className="docs-article" onClick={followArticleLink} dangerouslySetInnerHTML={{ __html: state.value }} />
}
