import { createHash } from 'node:crypto'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { workspaceDocsPath } from '../src/documentation/paths.js'

const dist = process.argv[2] ? pathToFileURL(resolve(process.argv[2]) + sep) : new URL('../dist/', import.meta.url)

async function listAssets(directory) {
  const entries = await readdir(new URL(directory, dist), { withFileTypes: true })
  const subdirectories = entries.filter(entry => entry.isDirectory())
  const nestedAssets = await Promise.all(
    subdirectories.map(entry => listAssets(`${directory}${entry.name}/`)),
  )
  const files = entries.filter(entry => entry.isFile()).map(entry => directory + entry.name)
  return [...files, ...nestedAssets.flat()]
}

const files = [
  'index.html',
  'manifest.webmanifest',
  'images/profile-cover.jpg',
  ...await listAssets('assets/'),
  ...await listAssets('icons/'),
].sort()

const hash = createHash('sha256').update(await readFile(new URL(import.meta.url)))
for (const file of files) {
  hash.update(file).update('\0')
  hash.update(await readFile(new URL(file, dist))).update('\0')
}

const version = hash.digest('hex').slice(0, 16)
const builtAssets = files.filter(file => file !== 'index.html').map(file => '/' + file)
const worker = `
const cachePrefix = 'personal-platform-shell-'
const cacheName = cachePrefix + '${version}'
const assets = new Set(${JSON.stringify(builtAssets)})
const workspaceDocsPath = ${workspaceDocsPath}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName)
    const requests = ['/', ...assets].map(url => new Request(url, { cache: 'reload' }))
    await cache.addAll(requests)
  })())
})

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys()
    await Promise.all(keys.filter(key => key.startsWith(cachePrefix) && key !== cacheName)
      .map(key => caches.delete(key)))
    await self.clients.claim()
  })())
})

async function cachedAsset(path) {
  const cache = await caches.open(cacheName)
  return cache.match(path)
}

self.addEventListener('fetch', event => {
  const { request } = event
  const url = new URL(request.url)
  if (request.method !== 'GET' || url.origin !== self.location.origin) return
  if (url.pathname.startsWith('/app/plugins/private-vault/authorize/')) return

  if (request.mode === 'navigate' && (url.pathname === '/' || url.pathname === '/index.html' || workspaceDocsPath.test(url.pathname) ||
      /^\\/(?:overview|settings(?:\\/[a-z0-9-]+)*|plugins(?:\\/[a-z0-9-]+)*|app\\/plugins(?:\\/[a-z0-9-]+)*|inbox(?:\\/[a-z0-9-]+)*|profile\\/[a-f0-9-]+)$/i.test(url.pathname) ||
      /^\\/app\\/plugins\\/identity\\/me\\/credentials\\/(?!(?:identity|model-services|proxy-services|platform|cordiss)\\.)(?=[a-z0-9-]{1,63}\\.)[a-z0-9]+(?:-[a-z0-9]+)*\\.(?=[a-z0-9-]{1,63}\\/)[a-z0-9]+(?:-[a-z0-9]+)*\\/[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(url.pathname) ||
      /^\\/app\\/plugins\\/storage\\/(?:users\\/[a-z0-9][a-z0-9._-]{0,127}|filesystem|remote\\/[a-z][a-z0-9-]{0,39})(?:\\/[^/?#]+)*$/i.test(url.pathname))) {
    event.respondWith(fetch(request).catch(async () => (await cachedAsset('/')) ?? Response.error()))
    return
  }
  if (assets.has(url.pathname)) {
    event.respondWith((async () => (await cachedAsset(url.pathname)) ?? fetch(request))())
  }
})
`

await writeFile(new URL('sw.js', dist), worker.trimStart())
