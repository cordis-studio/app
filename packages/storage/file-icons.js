const folder = { icon: 'Folder', tone: 'folder' }
const generic = { icon: 'File', tone: 'neutral' }
const document = { icon: 'FileText', tone: 'document' }
const code = { icon: 'FileCode2', tone: 'code' }
const config = { icon: 'SlidersHorizontal', tone: 'configuration' }
const archive = { icon: 'FileArchive', tone: 'archive' }
const data = { icon: 'Database', tone: 'data' }
const image = { icon: 'FileImage', tone: 'image' }
const music = { icon: 'FileMusic', tone: 'audio' }
const video = { icon: 'FileVideoCamera', tone: 'video' }
const spreadsheet = { icon: 'FileSpreadsheet', tone: 'data' }
const shell = { icon: 'Terminal', tone: 'code' }
const signature = { icon: 'FileKey2', tone: 'signature' }
const propertyList = { icon: 'ListTree', tone: 'configuration' }
const packageFile = { icon: 'Package', tone: 'archive' }
const packageExtensions = new Set(['app', 'appex', 'bundle', 'framework', 'plugin', 'prefpane', 'xpc'])

const fileNames = new Map([
  ['.qfilter', config], ['.editorconfig', config], ['.env', config],
  ['.gitignore', code], ['.gitattributes', code], ['.gitmodules', code],
  ['makefile', shell], ['dockerfile', code], ['containerfile', code],
  ['readme', document], ['license', document], ['changelog', document],
])

const folderNames = new Map([
  ['downloads', { icon: 'FolderDownloads', tone: 'folder' }],
  ['documents', { icon: 'FolderDocuments', tone: 'folder' }],
  ['music', { icon: 'FolderMusic', tone: 'folder' }],
  ['pictures', { icon: 'FolderPictures', tone: 'folder' }],
  ['videos', { icon: 'FolderVideos', tone: 'folder' }],
])
for (const [english, chinese] of [['downloads', '下载'], ['documents', '文档'], ['music', '音乐'],
  ['pictures', '图库'], ['videos', '视频']]) {
  folderNames.set(chinese, folderNames.get(english))
}

const extensions = new Map([
  [document, 'doc docx log md mdx odt pdf rst rtf tex txt'],
  [code, 'c cc cpp cs css go h hpp html java js jsx kt less lua mjs php py rb rs scss svelte swift ts tsx vue xml'],
  [{ icon: 'FileType2', tone: 'code' }, 'd.ts d.cts d.mts otf ttf woff woff2'],
  [config, 'conf config env ini properties qfilter toml yaml yml'],
  [propertyList, 'plist entitlements mobileconfig'],
  [signature, 'sig plist.sig asc cer crt der p12 pfx pem'],
  [{ icon: 'Languages', tone: 'document' }, 'strings stringsdict xcstrings'],
  [packageFile, 'dmg pkg mpkg dylib so dll'],
  [{ icon: 'FileJson2', tone: 'configuration' }, 'json jsonc jsonl'],
  [archive, '7z bz2 gz rar tar tar.bz2 tar.gz tar.xz tgz xz zip'],
  [data, 'db sql sqlite sqlite3'],
  [spreadsheet, 'csv numbers ods tsv xls xlsx'],
  [{ icon: 'Presentation', tone: 'archive' }, 'key odp ppt pptx'],
  [image, 'avif bmp gif heic ico jpeg jpg png raw svg tiff webp'],
  [music, 'aac aiff flac m4a mid mp3 ogg wav'],
  [video, 'avi m4v mkv mov mp4 mpeg webm'],
  [shell, 'bash command sh zsh'],
].flatMap(([descriptor, names]) => names.split(' ').map(name => [name, descriptor])))

export function getFileIcon(name, kind) {
  const basename = name.toLowerCase()
  if (kind === 'directory') {
    const extension = basename.slice(basename.lastIndexOf('.') + 1)
    return folderNames.get(basename) ?? (basename.includes('.') && packageExtensions.has(extension) ? packageFile : folder)
  }
  const exact = fileNames.get(basename)
  if (exact) return exact
  // Match the longest suffix first for multi-part extensions such as .d.ts.
  for (let dot = basename.indexOf('.'); dot !== -1; dot = basename.indexOf('.', dot + 1)) {
    const extension = extensions.get(basename.slice(dot + 1))
    if (extension) return extension
  }
  return generic
}
