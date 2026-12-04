import { readFile } from 'node:fs/promises'
import { extname } from 'node:path'
import { workspaceDocsPath } from './documentation/paths.js'

const publicFiles = new Map([
  ['/', 'index.html'],
  ['/index.html', 'index.html'],
  ['/manifest.webmanifest', 'manifest.webmanifest'],
  ['/sw.js', 'sw.js'],
  ['/images/profile-cover.jpg', 'images/profile-cover.jpg'],
])
const publicAsset = /^\/(?:assets|icons)\/(?:[a-z0-9][a-z0-9_.-]*\/)*[a-z0-9][a-z0-9_.-]*$/i
const workspacePage = /^\/(?:overview|settings(?:\/[a-z0-9-]+)*|plugins(?:\/[a-z0-9-]+)*|app\/plugins(?:\/[a-z0-9-]+)*|inbox(?:\/[a-z0-9-]+)*|profile\/[a-f0-9-]+)$/i
const storagePage = /^\/app\/plugins\/storage\/(?:users\/[a-z0-9][a-z0-9._-]{0,127}|filesystem|remote\/[a-z][a-z0-9-]{0,39})(?:\/[^/?#]+)*$/i
const personalCredentialPage = /^\/app\/plugins\/identity\/me\/credentials\/(?!(?:identity|model-services|proxy-services|platform|cordiss)\.)(?=[a-z0-9-]{1,63}\.)[a-z0-9]+(?:-[a-z0-9]+)*\.(?=[a-z0-9-]{1,63}\/)[a-z0-9]+(?:-[a-z0-9]+)*\/[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
export const isWorkspacePagePath = path => path === '/' || workspacePage.test(path) || storagePage.test(path) ||
  personalCredentialPage.test(path) || workspaceDocsPath.test(path)
const contentTypes = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.webmanifest', 'application/manifest+json; charset=utf-8'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
])

export function createWebHandler(root) {
  return async (request, response, path) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return false
    const approval = /^\/app\/plugins\/private-vault\/authorize\/[a-f0-9]{64}$/.test(path)
    const file = approval ? 'vault-upload.html' : publicFiles.get(path) ?? (publicAsset.test(path) ? path.slice(1) : isWorkspacePagePath(path) ? 'index.html' : undefined)
    if (!file) return false

    let body
    try {
      body = await readFile(new URL(file, root))
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'EISDIR') return false
      throw error
    }

    response.writeHead(200, {
      'Content-Type': contentTypes.get(extname(file)) ?? 'application/octet-stream',
      'Content-Length': body.length,
      'Cache-Control': file.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      ...(approval && {
        'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'",
      }),
    })
    response.end(request.method === 'HEAD' ? undefined : body)
    return true
  }
}
