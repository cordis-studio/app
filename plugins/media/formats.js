const kindByExtension = Object.freeze({
  jpg: ['image', 'image/jpeg'],
  jpeg: ['image', 'image/jpeg'],
  png: ['image', 'image/png'],
  gif: ['image', 'image/gif'],
  webp: ['image', 'image/webp'],
  avif: ['image', 'image/avif'],
  bmp: ['image', 'image/bmp'],
  mp3: ['audio', 'audio/mpeg'],
  wav: ['audio', 'audio/wav'],
  flac: ['audio', 'audio/flac'],
  ogg: ['audio', 'audio/ogg'],
  oga: ['audio', 'audio/ogg'],
  opus: ['audio', 'audio/ogg'],
  m4a: ['audio', 'audio/mp4'],
  aac: ['audio', 'audio/aac'],
  mp4: ['video', 'video/mp4'],
  m4v: ['video', 'video/mp4'],
  webm: ['video', 'video/webm'],
  ogv: ['video', 'video/ogg'],
  mov: ['video', 'video/quicktime'],
})

export const maximumMediaBytes = 256 * 1024 ** 2
export const mediaTypes = Object.freeze(['image', 'audio', 'video'])

export function mediaFormat(entry) {
  if (entry?.kind !== 'file' || typeof entry.name !== 'string') return undefined
  const suffix = /\.([a-z0-9]+)$/i.exec(entry.name)?.[1]?.toLowerCase()
  if (!Object.hasOwn(kindByExtension, suffix)) return undefined
  const [kind, mime] = kindByExtension[suffix]
  return { kind, mime }
}
