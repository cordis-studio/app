import assert from 'node:assert/strict'
import test from 'node:test'
import { displayPath, pathParts, resolvePath } from '../path-navigation.js'

test('typed paths stay within their authorized location', () => {
  const trail = [{ id: 'a', name: '资料' }, { id: 'b', name: '2026' }]
  assert.equal(displayPath(trail), '/资料/2026')
  assert.deepEqual(pathParts('/视频/../音乐', trail), ['音乐'])
  assert.deepEqual(pathParts('../照片', trail), ['资料', '照片'])
  assert.deepEqual(pathParts('/', trail), [])
  assert.deepEqual(pathParts('/中文/%2e%2e/Case Sensitive/'), ['中文', '%2e%2e', 'Case Sensitive'])
  assert.throws(() => pathParts('/../outside', trail), { code: 'pathOutside' })
  assert.throws(() => pathParts('../../../outside', trail), { code: 'pathOutside' })
  assert.throws(() => pathParts('', trail), { code: 'pathEmpty' })
  assert.throws(() => pathParts('   ', trail), { code: 'pathEmpty' })
  assert.throws(() => pathParts('/' + 'a/'.repeat(33), trail), { code: 'pathInvalid' })
})

test('path resolution follows authorized directory entries and verifies the destination', async () => {
  const lists = new Map([
    [undefined, [{ id: 'a', name: '资料', kind: 'directory' }, { id: 'f', name: '普通文件', kind: 'file' }]],
    ['a', [{ id: 'b', name: '照片', kind: 'directory' }, { id: 'c', name: 'Protected', kind: 'directory' }]],
    ['b', []],
  ])
  const visited = []
  const signal = new AbortController().signal
  const list = async parent => { visited.push(parent); if (!lists.has(parent)) throw Error('forbidden'); return lists.get(parent) }
  assert.deepEqual((await resolvePath(['资料', '照片'], list, signal)).map(item => item.id), ['a', 'b'])
  assert.deepEqual(visited, [undefined, 'a', 'b'])
  await assert.rejects(resolvePath(['普通文件'], list, signal), { code: 'pathMissing' })
  await assert.rejects(resolvePath(['资料', '缺失'], list, signal), { code: 'pathMissing' })
  await assert.rejects(resolvePath(['资料', 'protected'], list, signal), { code: 'pathMissing' })
  await assert.rejects(resolvePath(['资料', 'Protected'], list, signal), /forbidden/)
  await assert.rejects(resolvePath(['无标识'], async () => [{ kind: 'directory', name: '无标识' }], signal), { code: 'pathMissing' })
  const cancelled = new AbortController(); cancelled.abort()
  await assert.rejects(resolvePath(['资料'], list, cancelled.signal), { name: 'AbortError' })
  const cancelledDuringRead = new AbortController()
  await assert.rejects(resolvePath([], async () => {
    cancelledDuringRead.abort()
    return []
  }, cancelledDuringRead.signal), { name: 'AbortError' })
})

test('ambiguous names preserve an existing identity and otherwise require a choice', async () => {
  const first = { id: 'folder-a', name: '同名', kind: 'directory' }
  const second = { id: 'folder-b', name: '同名', kind: 'directory' }
  const signal = new AbortController().signal
  const list = async id => id ? [] : [first, second]
  await assert.rejects(resolvePath(['同名'], list, signal), { code: 'pathAmbiguous' })
  assert.equal((await resolvePath(['同名'], list, signal, [second]))[0].id, 'folder-b')
  await assert.rejects(resolvePath(['同名'], list, signal, [{ ...second, id: 'gone' }]), { code: 'pathAmbiguous' })
})

test('remote names containing separators and percent signs round trip through editable paths', () => {
  const trail = [{ name: 'a/b' }, { name: '%2F' }, { name: '..' }]
  const options = { escapeNames: true }
  const path = displayPath(trail, options)
  assert.equal(path, '/a%2Fb/%252F/%2E%2E')
  assert.deepEqual(pathParts(path, [], options), ['a/b', '%2F', '..'])
  assert.deepEqual(pathParts('../new', trail, options), ['a/b', '%2F', 'new'])
  assert.throws(() => pathParts('/../outside', trail, options), { code: 'pathOutside' })
})
