import assert from 'node:assert/strict'
import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import test from 'node:test'
import { createSharedUi } from '../shared/create-ui.mjs'

const { Avatar } = createSharedUi({ Button: 'button' })
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgUGj4DwACZAGgLoXfCgAAAABJRU5ErkJggg=='
const prefix = 'data:image/png;base64,'
const data = Buffer.from(png.slice(prefix.length), 'base64')
function markup(src, options = {}) { return renderToStaticMarkup(h(Avatar, { src, name: 'Alice', ...options })) }

test('only bounded canonical identity PNG is rendered as an image', () => {
  assert.match(markup(png), /<img /)
  const tooWide = Buffer.from(data); tooWide.writeUInt32BE(257, 16)
  const emptyDimension = Buffer.from(data); emptyDimension.writeUInt32BE(0, 20)
  const wrongHeaderLength = Buffer.from(data); wrongHeaderLength.writeUInt32BE(12, 8)
  const extraBytes = Buffer.concat([data.subarray(0, -12), Buffer.alloc(256 * 1024), data.subarray(-12)])
  const rejected = [undefined, null, '', 'https://example.invalid/avatar.png', '//example.invalid/avatar.png',
    '/v1/private.png', 'javascript:alert(1)', 'data:image/svg+xml;base64,PHN2Zz4=',
    'data:image/png;base64,AAAA', png + ' ', prefix + tooWide.toString('base64'),
    prefix + emptyDimension.toString('base64'), prefix + wrongHeaderLength.toString('base64'), prefix + extraBytes.toString('base64'),
    prefix + data.toString('base64').replace('iVBOR', 'iVB R')]
  for (const source of rejected) {
    const output = markup(source)
    assert.doesNotMatch(output, /<img\b|<link\b/)
    assert.match(output, /cordiss-ui-avatar__fallback/)
    assert.doesNotMatch(output, /example\.invalid|javascript:/)
  }
})

test('fallback semantics preserve identity, service and non-color status information', () => {
  assert.match(markup(null, { name: ' 陈小明 ', status: { label: '已启用', tone: 'success' } }), /aria-label="陈小明, 已启用"/)
  assert.match(markup(null, { name: '陈小明' }), />陈<\/span>/)
  assert.match(markup(null, { kind: 'service' }), /data-kind="service".*<svg/)
  assert.match(markup(null, { name: '' }), /aria-hidden="true".*<svg/)
  const decorative = markup(null, { 'aria-hidden': true, status: { label: '已停用', tone: 'neutral' } })
  assert.match(decorative, /aria-hidden="true"/)
  assert.match(decorative, /data-tone="neutral"/)
  assert.doesNotMatch(decorative, /role="img"/)
})
