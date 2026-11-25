import assert from 'node:assert/strict'
import test from 'node:test'
import { projectGoogleEntry } from '../plugins/external-storage/google-drive.js'
import { remoteDownloadHref, remoteListing, remoteTrail } from '../plugins/external-storage/remote-workspace.js'
import { maxDownloadBytes } from '../plugins/external-storage/transfer-limits.js'

test('remote listings retain identity, unknown metadata, truncation and read-only capabilities', () => {
  const source = { type: 'google-drive' }
  const folder = id => projectGoogleEntry({ id, name: '同名/目录', mimeType: 'application/vnd.google-apps.folder' })
  const doc = projectGoogleEntry({ id: 'document-id', name: '文档', mimeType: 'application/vnd.google-apps.document', capabilities: { canDownload: true } })
  const shortcut = projectGoogleEntry({ id: 'shortcut-id', name: '快捷方式', mimeType: 'application/vnd.google-apps.shortcut' })
  const first = folder('folder-a'), second = folder('folder-b')
  const result = remoteListing(source, '', { entries: [first, second, doc, shortcut], truncated: true })
  assert.notEqual(result.entries[0].id, result.entries[1].id)
  assert.deepEqual(result.entries.map(item => item.name), ['同名/目录', '同名/目录', '文档', '快捷方式'])
  assert.equal(result.entries[2].size, null)
  assert.equal(result.entries[2].updatedAt, null)
  assert.equal(result.entries[2].capabilities.download, true)
  assert.equal(result.entries[3].capabilities.download, false)
  assert.deepEqual(result.capabilities, {})
  assert.equal(result.truncated, true)
  assert.equal(remoteTrail(source, [second.pathSegment])[0].name, '同名/目录')
  const nested = remoteListing(source, second.pathSegment, { entries: [doc] }).entries[0]
  const href = new URL(remoteDownloadHref('test-drive', nested), 'http://localhost')
  assert.equal(href.searchParams.get('path'), `${second.pathSegment}/${doc.pathSegment}`)
  assert.equal(href.searchParams.get('source'), 'test-drive')
  assert.equal(remoteListing(source, '', { entries: [{ ...doc, capabilities: undefined }] }).entries[0].capabilities.download, false)
  assert.throws(() => remoteListing(source, '', { entries: [{ ...doc, pathSegment: undefined }] }))
})

test('WebDAV names remain location-relative and cannot expose write capabilities', () => {
  const result = remoteListing({ type: 'webdav' }, 'folder', { entries: [
    { name: 'file.txt', kind: 'file', size: 4, capabilities: { download: true, delete: true, move: true } },
  ], capabilities: { upload: true } })
  assert.equal(result.entries[0].id, 'folder/file.txt')
  assert.deepEqual(result.entries[0].capabilities, { download: true, thumbnail: false, preview: false })
  assert.deepEqual(result.capabilities, {})
})

test('Google downloads respect the byte limit without confusing preview, unknown size or native export', () => {
  const make = (size, overrides = {}) => projectGoogleEntry({ id: 'first', name: 'same.png', mimeType: 'image/png',
    size, capabilities: { canDownload: true }, ...overrides })
  for (const size of ['0', '0'.repeat(500) + '1', String(33 * 1024 ** 2), String(maxDownloadBytes - 1), String(maxDownloadBytes)]) {
    assert.equal(make(size).capabilities.download, true, `allowed size ${size}`)
  }
  for (const size of [String(maxDownloadBytes + 1), '9007199254740992', '9'.repeat(500)]) {
    const projected = make(size)
    assert.equal(projected.capabilities.download, false, `known oversized length ${size.slice(0, 20)}`)
    assert.equal(projected.capabilities.preview, false)
  }
  assert.equal(make('9007199254740992').size, null, 'an unrepresentable size still disables download')
  for (const size of [undefined, null, '', '-1', 'NaN']) assert.equal(make(size).capabilities.download, true)
  assert.equal(make(String(33 * 1024 ** 2)).capabilities.preview, false)
  assert.equal(make('1', { capabilities: { canDownload: false } }).capabilities.download, false)
  assert.equal(make('1', { capabilities: {} }).capabilities.download, false)
  assert.equal(make('1', { mimeType: 'application/vnd.google-apps.shortcut' }).capabilities.download, false)
  assert.equal(make(String(maxDownloadBytes + 1), { mimeType: 'application/vnd.google-apps.document' }).capabilities.download, true,
    'the source size does not predict the exported PDF size')
  assert.equal(make(undefined, { mimeType: 'application/vnd.google-apps.document' }).capabilities.download, true)
  const first = make(String(maxDownloadBytes + 1)), second = make('1', { id: 'second' })
  const listing = remoteListing({ type: 'google-drive' }, '', { entries: [first, second] })
  assert.notEqual(listing.entries[0].id, listing.entries[1].id)
  assert.deepEqual(listing.entries.map(entry => entry.capabilities.download), [false, true])
})

test('WebDAV capability limits do not change other source types or fabricate unknown sizes', () => {
  const entries = [
    { name: 'preview-limit.png', kind: 'file', size: 33 * 1024 ** 2 },
    { name: 'at-limit.png', kind: 'file', size: maxDownloadBytes },
    { name: 'over-limit.png', kind: 'file', size: maxDownloadBytes + 1 },
    { name: 'unsafe.png', kind: 'file', size: null, capabilities: { download: false } },
    { name: 'unknown.png', kind: 'file', size: null },
    { name: 'folder', kind: 'directory', size: null },
  ]
  const result = remoteListing({ type: 'webdav' }, '', { entries })
  assert.deepEqual(result.entries.map(entry => entry.capabilities.download), [true, true, false, false, true, false])
  assert.equal(result.entries[0].capabilities.preview, false)
  assert.deepEqual(result.capabilities, {})
  assert.equal(remoteListing({ type: 'other' }, '', { entries: [entries[2]] }).entries[0].capabilities.download, true)
})
