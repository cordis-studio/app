import MarkdownIt from 'markdown-it'
import { serviceLinks } from './paths.js'

const markdown = new MarkdownIt({ html: false })
const escape = markdown.utils.escapeHtml
const articles = new WeakMap()
const documentationOrigin = 'https://docs.invalid'

// Documents can be read on their own or as the default article inside a
// service or the catalog home. Resolve links against the actual source page.
markdown.renderer.rules.link_open = (tokens, index, options, env, renderer) => {
  const token = tokens[index]
  const href = token.attrGet('href')
  if (href && !href.startsWith('#') && !href.startsWith('/') && !/^[a-z][a-z0-9+.-]*:/i.test(href)) {
    const url = new URL(href, env.base)
    if (url.origin === documentationOrigin) token.attrSet('href', url.pathname + url.search + url.hash)
  }
  return renderer.renderToken(tokens, index, options)
}
const renderImage = markdown.renderer.rules.image
markdown.renderer.rules.image = (tokens, index, options, env, renderer) => {
  const src = tokens[index].attrGet('src')
  let url
  try { url = new URL(src, env.base) } catch { /* Only local images are displayed. */ }
  if (url?.origin !== documentationOrigin) return escape(tokens[index].content)
  tokens[index].attrSet('src', url.pathname + url.search)
  return renderImage(tokens, index, options, env, renderer)
}

export function renderArticle(serviceId, page) {
  const saved = articles.get(page)
  if (saved) return saved
  let content
  if (page.path.endsWith('.md')) {
    // Skill manifests keep the original YAML in the raw resource. Browsers
    // display the instructions, with the document title supplied by the page.
    const source = page.content.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '')
    const env = { base: new URL(serviceLinks(serviceId).html + page.path, documentationOrigin) }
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
