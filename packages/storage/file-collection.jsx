import './browser.css'

export function createFileCollection(React, ResourceTable) {
  const { createElement: h } = React

  return function FileCollection({ rows, columns, layout, iconSize, gridLabel, renderEntry }) {
    if (!rows.length) return null
    if (layout === 'list') return h(ResourceTable, { columns, rows, rowKey: entry => entry.id })

    return h('ul', { className: 'storage-file-grid', 'data-icon-size': iconSize, 'aria-label': gridLabel },
      rows.map(entry => h('li', { key: entry.id, className: 'storage-file-tile' }, renderEntry(entry))),
    )
  }
}
