import assert from 'node:assert/strict'
import test from 'node:test'
import { mediaEditorHref, mediaListHref, readMediaView, writeMediaView } from '../plugins/media-subscriptions/view-state.js'

const id = 's-12345678-1234-1234-1234-123456789abc'
const root = 'https://cordiss.example/app/plugins/media-subscriptions'

test('media source and page restore from bounded, nonsecret URL parameters', () => {
  assert.deepEqual(readMediaView(''), { sourceId: 'all', page: 1 })
  assert.deepEqual(readMediaView(`?q=%E7%8C%AB&media-source=${id}&media-page=3`), { sourceId: id, page: 3 })
  assert.deepEqual(readMediaView('?media-source=bad&media-page=100001'), { sourceId: 'all', page: 1 })
  assert.deepEqual(readMediaView('?media-source=legacy-feed&media-page=-1'), { sourceId: 'legacy-feed', page: 1 })
  const next = writeMediaView(root + '?q=cat&other=kept', { sourceId: id, page: 2 })
  const params = new URL(next, root).searchParams
  assert.equal(params.get('media-source'), id); assert.equal(params.get('media-page'), '2')
  assert.equal(params.get('q'), 'cat'); assert.equal(params.get('other'), 'kept')
  const reset = new URL(writeMediaView(new URL(next, root).href, { sourceId: 'all', page: 1 }), root)
  assert.equal(reset.searchParams.has('media-source'), false); assert.equal(reset.searchParams.has('media-page'), false)
  assert.equal(reset.searchParams.get('q'), 'cat')
})

test('editor pages retain list state without placing form credentials in the URL', () => {
  const list = `${root}?q=cat&media-source=${id}&media-page=3`
  const edit = new URL(mediaEditorHref(list, id), root)
  assert.equal(edit.pathname, '/app/plugins/media-subscriptions/sources/edit')
  assert.equal(edit.searchParams.get('media-edit'), id)
  assert.equal(edit.searchParams.get('media-page'), '3')
  const back = new URL(mediaListHref(edit.href), root)
  assert.equal(back.pathname, '/app/plugins/media-subscriptions')
  assert.equal(back.searchParams.has('media-edit'), false)
  assert.equal(back.searchParams.get('media-source'), id)
  assert.equal(back.searchParams.get('q'), 'cat')
  assert.throws(() => mediaEditorHref(list, 'legacy-feed'), /Invalid editable source/)
})
