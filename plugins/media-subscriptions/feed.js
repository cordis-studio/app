import { createHash } from 'node:crypto'
import { SaxesParser } from 'saxes'
import { parseDownloadUrl } from '../downloads/transport.js'

const atom = 'http://www.w3.org/2005/Atom'
const counted = new Set(['title', 'published', 'updated', 'pubDate'])
const maxItems = 150

function enclosure(type, rawUrl, relativeTo, length) {
  if (!rawUrl || !/^(audio|video)\/[a-z0-9.+-]+$/i.test(type ?? '')) return null
  try {
    const url = parseDownloadUrl(new URL(rawUrl, relativeTo).href)
    const id = createHash('sha256').update(url.href).digest('hex')
    const size = /^\d{1,15}$/.test(length ?? '') && Number.isSafeInteger(Number(length)) ? Number(length) : null
    return { id, url: url.href, kind: type.toLowerCase().startsWith('audio/') ? 'audio' : 'video', size }
  } catch {
    return null
  }
}

export function parseMediaFeed(xml, baseUrl) {
  const parser = new SaxesParser({ xmlns: true })
  const entries = new Map()
  const stack = []
  let format
  let item
  let label = ''
  let truncated = false
  function invalid() { throw new Error('Invalid syndication feed') }
  parser.on('doctype', invalid)
  parser.on('error', invalid)
  parser.on('opentag', tag => {
    const sameNamespace = format === 'atom' ? tag.uri === atom : tag.uri === ''
    const node = { name: sameNamespace ? tag.local : '', text: '' }
    const parent = stack.at(-1)?.name
    stack.push(node)
    if (stack.length > 32) return invalid()
    if (stack.length === 1) {
      if (tag.local === 'feed' && tag.uri === atom) format = 'atom'
      else if (tag.local === 'rss' && tag.uri === '') format = 'rss'
      else return invalid()
      node.name = tag.local
    }
    if ((format === 'rss' && node.name === 'item' && parent === 'channel' && stack.length === 3) ||
        (format === 'atom' && node.name === 'entry' && parent === 'feed' && stack.length === 2)) {
      item = { title: '', time: '', media: [], depth: stack.length }
    }
    if (item && stack.length === item.depth + 1) {
      const attr = name => tag.attributes[name]?.value
      const url = node.name === 'enclosure' ? attr('url')
        : node.name === 'link' && attr('rel') === 'enclosure' ? attr('href') : null
      if (item.media.length >= 8) return
      const media = enclosure(attr('type'), url, baseUrl, attr('length'))
      if (media) item.media.push(media)
    }
  })
  function text(value) {
    const field = stack.findLast(node => counted.has(node.name))
    if (field && field.text.length < 400) field.text += value.slice(0, 400 - field.text.length)
  }
  parser.on('text', text)
  parser.on('cdata', text)
  parser.on('closetag', () => {
    const depth = stack.length
    const { name, text } = stack.pop()
    const plain = text.replace(/\s+/gu, ' ').trim()
    if (item && item.depth + 1 === depth) {
      if (name === 'title') item.title = plain
      else if (counted.has(name) && (!item.time || name === 'published')) item.time = plain
    } else if (item && item.depth === depth) {
      const timestamp = Date.parse(item.time)
      for (const media of item.media) {
        if (entries.has(media.id)) continue
        if (entries.size >= maxItems) { truncated = true; break }
        entries.set(media.id, {
          ...media, title: item.title, publishedAt: Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null,
        })
      }
      item = null
    } else if (name === 'title' && !item && depth === (format === 'rss' ? 3 : 2)) label = plain
  })
  parser.write(xml).close()
  if (!format) invalid()
  return { label, items: Array.from(entries.values()), truncated }
}
