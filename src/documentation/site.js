import MarkdownIt from 'markdown-it'

const markdown = new MarkdownIt({ html: false })
const escape = markdown.utils.escapeHtml
const articles = new WeakMap()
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

export function serviceLinks(id) {
  return { html: `/docs/services/${id}/`, raw: `/docs/raw/${id}/` }
}

export function sortServices(services) {
  return services.slice().sort((a, b) => {
    if (a.id === 'platform') return -1
    if (b.id === 'platform') return 1
    return collator.compare(a.title, b.title) || a.id.localeCompare(b.id)
  })
}

export function describe(service, origin = '') {
  const base = serviceLinks(service.id)
  return { id: service.id, title: service.title, ...(service.version && { version: service.version }),
    html: origin + base.html, raw: origin + base.raw,
    pages: service.pages.map(({ path, title }) => ({ path, title, kind: pageKind(path),
      html: origin + base.html + path, raw: origin + base.raw + path })) }
}

export function rawDirectory(services, origin, single) {
  const lines = single ? [] : ['# CordisS 服务文档', '', `[JSON 索引](${origin}/docs/index.json)`, '']
  for (const service of services) {
    const { title, raw, pages } = describe(service, origin)
    lines.push(single ? '# ' + plainLabel(title) : `## [${plainLabel(title)}](${raw})`, '')
    for (const page of pages) lines.push(`- [${plainLabel(page.title)}](${page.raw}) · ${kindLabel(page.path)}`)
    lines.push('')
  }
  return lines.join('\n') + '\n'
}

function renderArticle(page) {
  const saved = articles.get(page)
  if (saved) return saved
  let content
  if (page.path.endsWith('.md')) {
    // Skill manifests keep the original YAML in the raw resource. Browsers
    // display the instructions, with the document title supplied by the page.
    const source = page.content.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '')
    const env = {}
    const tokens = markdown.parse(source, env)
    // Use a source heading as the article title when present. Preserve its text.
    if (tokens[0]?.type !== 'heading_open' || tokens[0].tag !== 'h1') {
      content = '<h1>' + escape(page.title) + '</h1>'
    } else content = ''
    const ids = new Map()
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].type !== 'heading_open') continue
      const base = (tokens[i + 1]?.content ?? '').toLowerCase().trim().replace(/[^\p{L}\p{N}_\s-]/gu, '').replace(/\s+/g, '-')
      if (!base) continue
      const count = ids.get(base) ?? 0
      ids.set(base, count + 1)
      tokens[i].attrSet('id', count ? base + '-' + count : base)
    }
    content += markdown.renderer.render(tokens, markdown.options, env)
  } else {
    content = '<h1>' + escape(page.title) + '</h1><pre><code>' + escape(page.content) + '</code></pre>'
  }
  articles.set(page, content)
  return content
}

function pageList(service, current) {
  const base = serviceLinks(service.id).html
  return '<ul class="pages">' + service.pages.map(page =>
    `<li><a href="${base}${page.path}"${page === current ? ' aria-current="page"' : ''}><span>${escape(page.title)}</span><small>${kindLabel(page.path)}</small></a></li>`
  ).join('') + '</ul>'
}

function serviceCard(service) {
  return `<section class="card"><h2><a href="${serviceLinks(service.id).html}">${escape(service.title)}</a></h2>${pageList(service)}</section>`
}

function renderDirectory(services, query) {
  const term = query.trim().toLowerCase()
  const containsTerm = value => value.toLowerCase().includes(term)
  const matches = []
  for (const item of services) {
    const pages = [item.id, item.title].some(containsTerm)
      ? item.pages
      : item.pages.filter(page => [page.path, page.title, page.content].some(containsTerm))
    if (pages.length) matches.push(serviceCard({ ...item, pages }))
  }
  return `<div class="intro">
    <h1>服务文档</h1>
    <form action="/docs/" role="search">
      <input type="search" name="q" aria-label="搜索服务和文档" placeholder="搜索服务和文档" value="${escape(query)}">
      <button type="submit">搜索</button>
    </form>
  </div>` + (matches.length ? '<div class="collections">' + matches.join('') + '</div>' : '<p>没有匹配的文档。</p>')
}

export function renderSite(services, service, page, query) {
  const title = page?.title ?? service?.title ?? '服务文档'
  const base = service && serviceLinks(service.id)
  const raw = base ? base.raw + (page?.path ?? '') : '/docs/raw/'
  const crumb = service ? '<a href="/docs/">服务文档</a><span aria-hidden="true">/</span>' +
    (page ? `<a href="${base.html}">${escape(service.title)}</a>` : escape(service.title)) : '服务文档'
  let body
  if (page) {
    body = `<div class="reading">
      <aside><h2><a href="${base.html}">${escape(service.title)}</a></h2>${pageList(service, page)}</aside>
      <article>${renderArticle(page)}</article>
    </div>`
  } else if (service) {
    body = `<div class="collection"><h1>${escape(service.title)}</h1>${pageList(service)}</div>`
  } else {
    body = renderDirectory(services, query)
  }
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${escape(title)} · CordisS</title>
  <link rel="icon" href="/icons/cordiss-mark-32.png">
  <link rel="stylesheet" href="/docs/site.css">
  <link rel="alternate" type="${page?.path.endsWith('.json') ? 'application/json' : 'text/plain'}" href="${raw}">
  <link rel="index" type="application/json" href="/docs/index.json">
</head>
<body>
  <a class="skip" href="#content">跳到正文</a>
  <header><div class="bar">
    <nav aria-label="页面路径">
      <a class="brand" href="/docs/"><img src="/icons/cordiss-mark-32.png" width="28" height="28" alt="">CordisS</a>
      <span aria-hidden="true">/</span>${crumb}
    </nav>
    <div class="actions">
      <a href="${raw}">${page ? '查看原文' : '原文目录'}</a>
      <a href="/docs/index.json" aria-label="JSON 索引">JSON</a>
    </div>
  </div></header>
  <main id="content">${body}</main>
</body>
</html>`
}
