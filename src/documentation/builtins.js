import { readFile } from 'node:fs/promises'
import { validateDocumentation } from '@cordiss/plugin-sdk'

// Non-installable services live in the Host. SDK plugins contribute their own
// active package snapshots at runtime through LocalPluginCatalog.listDocumentation.
const sources = {
  platform: 'src/handbook/',
  identity: 'plugins/identity/handbook/',
  device: 'plugins/device/handbook/',
  'private-vault': 'plugins/private-vault/handbook/',
  storage: 'packages/storage/handbook/',
  tasks: 'packages/storage/handbook/tasks/',
  media: 'plugins/media/handbook/',
  backups: 'plugins/backups/handbook/',
  downloads: 'plugins/downloads/handbook/',
  'external-storage': 'plugins/external-storage/handbook/',
}

export async function readBuiltinDocumentation() {
  const root = new URL('../../', import.meta.url)
  return Promise.all(Object.entries(sources).map(async ([id, location]) => {
    const directory = new URL(location, root)
    const declaration = validateDocumentation(JSON.parse(await readFile(new URL('catalog.json', directory), 'utf8')))
    const pages = await Promise.all(declaration.pages.map(async page => ({
      ...page, content: await readFile(new URL(page.path, directory), 'utf8'),
    })))
    return { id, title: declaration.title, source: 'builtin', pages }
  }))
}
