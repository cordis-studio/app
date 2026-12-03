import { createElement as h } from 'react'
import { Braces, ChevronRight, FileCode2, FileText, Folder, Puzzle, Search } from 'lucide-react'
import { docsHome, serviceLinks, workspaceDocsHome } from './paths.js'

export function documentationLabels(locale = 'zh-CN') {
  return locale.startsWith('en') ? {
    title: 'Service documentation', builtin: 'Built-in documentation', plugin: 'Plugin documentation',
    search: 'Search documentation', results: 'Search results', empty: 'No documents found.',
    tree: 'Document tree', raw: 'View source', rawIndex: 'Source directory', json: 'JSON index',
    missing: 'This document is unavailable.', retry: 'Retry',
  } : {
    title: '服务文档', builtin: '内置文档', plugin: '插件文档',
    search: '搜索文档', results: '搜索结果', empty: '没有匹配的文档',
    tree: '文档目录', raw: '查看原文', rawIndex: '原文目录', json: 'JSON 索引',
    missing: '这篇文档暂不可用', retry: '重试',
  }
}

function filesByFolder(pages) {
  const root = { folders: new Map(), pages: [] }
  for (const page of pages) {
    let branch = root
    for (const name of page.path.split('/').slice(0, -1)) {
      if (!branch.folders.has(name)) branch.folders.set(name, { folders: new Map(), pages: [] })
      branch = branch.folders.get(name)
    }
    branch.pages.push(page)
  }
  return root
}

const glyph = (Icon, size = 16) => h(Icon, { size, strokeWidth: 1.75, 'aria-hidden': true })

function branch(label, Icon, children, open, key, className) {
  return h('details', { key, className, open: open || undefined },
    h('summary', { title: label }, glyph(ChevronRight, 14), Icon && glyph(Icon), h('span', null, label)),
    children)
}

function pageIcon(page) {
  if (page.kind === 'skill') return FileCode2
  return page.kind === 'json' ? Braces : FileText
}

export function DocumentSearch({ query, labels, onSearch, workspace }) {
  return h('form', { className: 'docs-search', action: workspace ? workspaceDocsHome : docsHome, role: 'search',
    onSubmit: onSearch && (event => {
      event.preventDefault()
      onSearch(new FormData(event.currentTarget).get('q')?.trim() ?? '')
    }) },
    h('input', { key: query, type: 'search', name: 'q', 'aria-label': labels.search, placeholder: labels.search, defaultValue: query, maxLength: 200 }),
    h('button', { type: 'submit', 'aria-label': labels.search, title: labels.search }, glyph(Search)))
}

export function DocumentTree({ services, selected, query = '', labels, workspace = false, onNavigate }) {
  function files(node, service, parent = '') {
    const active = service.id === selected.service?.id ? selected.page?.path : undefined
    const base = (workspace ? '/app' : '') + serviceLinks(service.id).html
    return h('ul', { className: 'docs-tree-children' },
      [...node.folders].map(([name, child]) => {
        const prefix = parent + name + '/'
        return h('li', { key: prefix }, branch(name, Folder, files(child, service, prefix),
          Boolean(query) || active?.startsWith(prefix), prefix, 'docs-tree-folder'))
      }),
      node.pages.map(page => h('li', { key: page.path }, h('a', {
        href: base + page.path, onClick: onNavigate, title: page.title,
        'aria-current': page.path === active ? 'page' : undefined,
      }, glyph(pageIcon(page)), h('span', null, page.title)))))
  }

  return h('div', { className: 'docs-tree' }, ['builtin', 'plugin'].map(kind => {
    const items = services.filter(service => service.source === kind)
    if (!items.length) return null
    const rows = h('ul', null, items.map(service => h('li', { key: service.id }, branch(service.title,
      kind === 'plugin' ? Puzzle : Folder, files(filesByFolder(service.pages), service),
      Boolean(query) || service.id === selected.service?.id, service.id, 'docs-tree-service'))))
    return branch(labels[kind], null, rows, true, kind, 'docs-tree-group')
  }))
}

export function DocumentResults({ services, labels, workspace = false, onNavigate }) {
  return h('section', { className: 'docs-results' },
    h('h1', null, labels.results),
    !services.length && h('p', { role: 'status' }, labels.empty),
    services.map(service => h('section', { key: service.id }, h('h2', null, service.title),
      h('ul', null, service.pages.map(page => h('li', { key: page.path },
        h('a', { href: (workspace ? '/app' : '') + serviceLinks(service.id).html + page.path, onClick: onNavigate },
          glyph(pageIcon(page)), page.title)))))))
}
