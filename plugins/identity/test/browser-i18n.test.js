import assert from 'node:assert/strict'
import test from 'node:test'
import { createIdentityBrowserPlugin, groupDetailId, identityMessages } from '../browser.js'

function placeholders(text) {
  return [...text.matchAll(/\{([a-z]+)\}/g)].map(([, name]) => name).sort()
}

test('identity message catalogs share the same keys and interpolation parameters', () => {
  const { 'zh-CN': chinese, en: english } = identityMessages
  assert.deepEqual(Object.keys(chinese).sort(), Object.keys(english).sort())
  for (const [key, value] of Object.entries(chinese)) {
    assert.ok(value.trim() && english[key].trim(), `${key} needs both labels`)
    assert.deepEqual(placeholders(english[key]), placeholders(value), `${key} parameters`)
  }
  assert.deepEqual(placeholders(english.moreForKey), ['name'])
})

test('group details accept only the scoped UUID route', () => {
  const id = '12345678-1234-1234-1234-123456789abc'
  assert.equal(groupDetailId(`#/app/plugins/identity/manage/groups/${id}`), id)
  assert.equal(groupDetailId(`#/app/plugins/identity/manage/groups/${id}/extra`), undefined)
  assert.equal(groupDetailId('#/app/plugins/identity/manage/groups/not-a-uuid'), undefined)
})

test('the page and footer register scoped labels with the shared catalog', () => {
  const Button = () => null
  const onOpen = () => {}
  const plugin = createIdentityBrowserPlugin({
    React: { createElement() {} }, Button, onOpen, invokeAction() {},
    shared: {
      ConfirmAction: Button, ResourceTable: Button, SchemaForm: Button, StatusMessage: Button,
      Tabs: Button, TabsList: Button, TabsTrigger: Button, TabsContent: Button,
    },
  })
  assert.equal(plugin.messages, identityMessages)
  let dashboard
  let footer
  plugin.apply({
    platformDashboard: { register: entry => { dashboard = entry } },
    platformActivity: { registerFooterEntry: entry => { footer = entry } },
  })
  const label = { key: 'moduleTitle', fallback: identityMessages['zh-CN'].moduleTitle }
  assert.deepEqual(dashboard.label, label)
  assert.deepEqual(footer.label, label)
  assert.equal(footer.onActivate, onOpen)
})
