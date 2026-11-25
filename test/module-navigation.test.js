import assert from 'node:assert/strict'
import test from 'node:test'
import { defaultChildFor, groupModuleEntries } from '../web/src/module-navigation.js'

test('module defaults require an explicit accessible child', () => {
  const menus = [
    { href: '/app/plugins/example' },
    { href: '/app/plugins/example/overview', parentHref: '/app/plugins/example', isDefault: true },
    { href: '/app/plugins/example/history', parentHref: '/app/plugins/example' },
  ]
  assert.equal(defaultChildFor('/app/plugins/example', menus), '/app/plugins/example/overview')
  assert.equal(defaultChildFor('/app/plugins/example/history', menus), undefined)
  assert.equal(defaultChildFor('/app/plugins/example', [menus[0], menus[2]]), undefined)
  assert.equal(defaultChildFor('/app/plugins/example', [menus[1]]), undefined)
})

test('module sections preserve ungrouped entries and group related menu items', () => {
  const entries = [{ href: '#one', group: 'Gateway' }, { href: '#two', group: 'Proxy' },
    { href: '#three', group: 'Gateway' }, { href: '#four' }]
  const groups = groupModuleEntries(entries)
  assert.deepEqual(groups.map(group => [group.label, group.entries.map(item => item.href)]), [
    ['Gateway', ['#one', '#three']], ['Proxy', ['#two']], [undefined, ['#four']],
  ])
})
