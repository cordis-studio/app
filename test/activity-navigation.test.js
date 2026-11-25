import assert from 'node:assert/strict'
import test from 'node:test'
import { navigationIsPinned, navigationPinChange } from '../web/src/activity-navigation.js'

test('new plugins and the private vault start in More, while explicit choices remain reversible', () => {
  const preferences = { hiddenNavigation: [], pinnedNavigation: [] }
  const vault = '#/app/plugins/private-vault'
  const plugin = '#/app/plugins/new-plugin'
  assert.equal(navigationIsPinned('#overview', preferences), true)
  assert.equal(navigationIsPinned('#/app/plugins/storage', preferences), true)
  assert.equal(navigationIsPinned(vault, preferences), false)
  assert.equal(navigationIsPinned(plugin, preferences), false)
  const pinned = navigationPinChange(preferences, vault, true)
  assert.equal(navigationIsPinned(vault, pinned), true)
  assert.equal(navigationIsPinned(plugin, pinned), false)
  const hidden = navigationPinChange(pinned, vault, false)
  assert.equal(navigationIsPinned(vault, hidden), false)
  assert.equal(navigationIsPinned('#overview', navigationPinChange(hidden, '#overview', false)), false)
})
