import assert from 'node:assert/strict'
import test from 'node:test'
import { sidebarLocationPresentation } from '../plugins/external-storage/location-labels.js'

test('only the exact Google Drive prefix is projected away in the sidebar', () => {
  const cases = [
    ['google-drive', 'Google Drive · 账号甲', '账号甲'],
    ['google-drive', 'Google Drive ·   自定义 · 名称  ', '  自定义 · 名称  '],
    ['google-drive', 'Google Drive · ', 'Google Drive · '],
    ['google-drive', 'Google Drive ·    ', 'Google Drive ·    '],
    ['google-drive', 'google drive · 账号', 'google drive · 账号'],
    ['google-drive', 'Google Drive ·账号', 'Google Drive ·账号'],
    ['webdav', 'Google Drive · 自定义', 'Google Drive · 自定义'],
    ['onedrive', 'Google Drive · 自定义', 'Google Drive · 自定义'],
    ['future-provider', 'Google Drive · 自定义', 'Google Drive · 自定义'],
  ]
  for (const [type, label, expected] of cases) {
    const source = { type, label }
    const result = sidebarLocationPresentation(source)
    assert.equal(result.displayLabel, expected)
    assert.equal(result.accessibleLabel, label)
    assert.equal(source.label, label)
  }
})

test('provider descriptions come from type and retain the full source name', () => {
  assert.deepEqual(sidebarLocationPresentation({ type: 'google-drive', label: 'Google Drive · 同名' }), {
    displayLabel: '同名', accessibleLabel: 'Google Drive · 同名', provider: 'Google Drive', tooltip: 'Google Drive · 同名',
  })
  assert.deepEqual(sidebarLocationPresentation({ type: 'webdav', label: '同名' }), {
    displayLabel: '同名', accessibleLabel: '同名', provider: 'WebDAV', tooltip: '同名 · WebDAV',
  })
  assert.deepEqual(sidebarLocationPresentation({ type: 'one-drive', label: '同名' }), {
    displayLabel: '同名', accessibleLabel: '同名', provider: 'OneDrive', tooltip: '同名 · OneDrive',
  })
  assert.deepEqual(sidebarLocationPresentation({ type: 'unknown', label: 'Google Drive · 同名' }), {
    displayLabel: 'Google Drive · 同名', accessibleLabel: 'Google Drive · 同名', provider: null, tooltip: 'Google Drive · 同名',
  })
})
