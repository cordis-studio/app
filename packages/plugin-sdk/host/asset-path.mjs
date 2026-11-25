export const catalogPath = '/_cordiss/plugins'
export function pluginAssetPath(id, revision, filename) {
  return [catalogPath, id, revision, filename].join('/')
}
