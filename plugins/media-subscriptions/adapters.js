import { parseMediaFeed } from './feed.js'
import { mediaUrl, openMedia, readMediaJson, readMediaResponse } from './network.js'
import { parseDownloadUrl } from '../downloads/transport.js'

const pageSize = 25
const title = (zh, en) => ({ 'zh-CN': zh, en })
const urlField = { name: 'url', type: 'url', label: title('地址', 'Address'), required: true }
const usernameField = { name: 'username', type: 'text', label: title('用户名', 'Username'), required: true }
const passwordField = { name: 'password', type: 'secret', label: title('密码', 'Password'), required: true }
const clean = value => String(value ?? '').replace(/<[^>]*>/g, '').replace(/&(?:amp|lt|gt|quot|#39);/g,
  value => ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" })[value]).trim().slice(0, 400)

function baseUrl(value, allowPrivate) {
  const url = mediaUrl(value, { allowPrivate })
  if (url.search) throw new TypeError('Server address must not include a query')
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url.href
}

function fixed(type, name, search) {
  return { type, title: name, fields: [], capabilities: { playback: true },
    prepare() { return { fields: {}, secret: {} } }, search }
}

function bilibili() {
  return fixed('bilibili', title('哔哩哔哩', 'Bilibili'), async ({ query, page, signal }) => {
    if (!query) return { items: [], more: false }
    let directId = /^BV[A-Za-z0-9]{10}$/.test(query) ? query : ''
    let part = ''
    if (!directId) {
      try {
        let url = new URL(query)
        if (url.protocol === 'https:' && url.hostname === 'b23.tv') {
          directId = /^\/(BV[A-Za-z0-9]{10})(?:\/|$)/.exec(url.pathname)?.[1] ?? ''
          if (!directId && /^\/[A-Za-z0-9]{6,12}\/?$/.test(url.pathname)) {
            const resolved = await openMedia(url, { signal, headers: { 'user-agent': 'Mozilla/5.0' } })
            resolved.response.destroy()
            url = resolved.url
          }
        }
        if (url.protocol === 'https:' && ['www.bilibili.com', 'm.bilibili.com', 'bilibili.com'].includes(url.hostname)) {
          directId ||= /^\/video\/(BV[A-Za-z0-9]{10})(?:\/|$)/.exec(url.pathname)?.[1] ?? ''
          if (/^[1-9]\d{0,5}$/.test(url.searchParams.get('p') ?? '')) part = url.searchParams.get('p')
        }
      } catch {}
    }
    if (directId) return { items: page === 1 ? [{ id: directId, title: directId, author: '', kind: 'video',
      playback: { mode: 'embed', url: `https://player.bilibili.com/player.html?bvid=${directId}${part ? `&p=${part}` : ''}` },
      externalUrl: `https://www.bilibili.com/video/${directId}/${part ? `?p=${part}` : ''}` }] : [], more: false }
    const url = new URL('https://api.bilibili.com/x/web-interface/search/type')
    url.search = new URLSearchParams({ search_type: 'video', keyword: query, page: String(page), page_size: String(pageSize) })
    const data = await readMediaJson(url, { signal, headers: { 'user-agent': 'Mozilla/5.0', referer: 'https://search.bilibili.com/' } })
    if (data.code !== 0 || !Array.isArray(data.data?.result)) throw new Error('Bilibili search unavailable')
    const items = data.data.result.filter(item => /^BV[A-Za-z0-9]{10}$/.test(item.bvid ?? '')).map(item => ({
      id: item.bvid, title: clean(item.title), author: clean(item.author), kind: 'video',
      playback: { mode: 'embed', url: `https://player.bilibili.com/player.html?bvid=${item.bvid}` },
      externalUrl: `https://www.bilibili.com/video/${item.bvid}/`,
    }))
    return { items, more: page < Number(data.data.numPages ?? page) }
  })
}

function audius() {
  return fixed('audius', title('Audius 音乐', 'Audius music'), async ({ query, page, signal }) => {
    const url = new URL(query ? 'https://api.audius.co/v1/tracks/search' : 'https://api.audius.co/v1/tracks/trending')
    url.searchParams.set('limit', String(pageSize))
    url.searchParams.set('offset', String((page - 1) * pageSize))
    if (query) url.searchParams.set('query', query)
    const data = await readMediaJson(url, { signal, headers: { 'user-agent': 'CordisS-Media/1.0' } })
    if (!Array.isArray(data.data)) throw new Error('Audius search unavailable')
    const items = data.data.filter(item => /^[A-Za-z0-9]{1,64}$/.test(item.id ?? '')).map(item => ({
      id: item.id, title: clean(item.title), author: clean(item.user?.name), kind: 'audio',
      playback: { mode: 'audio', url: `https://api.audius.co/v1/tracks/${item.id}/stream` },
      ...(typeof item.permalink === 'string' && item.permalink.startsWith('/') && !item.permalink.startsWith('//') &&
        { externalUrl: `https://audius.co${item.permalink}` }),
    }))
    return { items, more: data.data.length >= pageSize }
  })
}

function radioBrowser() {
  const adapter = fixed('radio-browser', title('网络电台', 'Internet radio'), async ({ query, page, signal }) => {
    const url = new URL('https://de1.api.radio-browser.info/json/stations/search')
    const params = { limit: String(pageSize), offset: String((page - 1) * pageSize), hidebroken: 'true',
      order: 'clickcount', reverse: 'true' }
    if (query) params.name = query
    else params.countrycode = 'CN'
    url.search = new URLSearchParams(params)
    const data = await readMediaJson(url, { signal, headers: { 'user-agent': 'CordisS-Media/1.0' } })
    if (!Array.isArray(data)) throw new Error('Radio search unavailable')
    const items = data.flatMap(station => {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(station.stationuuid ?? '') || !clean(station.name)) return []
      try {
        const stream = parseDownloadUrl(station.url_resolved)
        const result = { id: station.stationuuid, title: clean(station.name), author: clean(station.country),
          kind: 'audio', playback: { mode: 'audio', url: stream.href, report: true } }
        try { if (station.homepage) result.externalUrl = parseDownloadUrl(station.homepage).href } catch {}
        return [result]
      } catch { return [] }
    })
    return { items, more: data.length >= pageSize }
  })
  adapter.onOpen = async ({ itemId, signal }) => {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(itemId)) throw new TypeError('Invalid station')
    await readMediaJson(`https://de1.api.radio-browser.info/json/url/${itemId}`,
      { signal, headers: { 'user-agent': 'CordisS-Media/1.0' } })
  }
  return adapter
}

function rss() {
  return { type: 'rss', title: title('RSS / Atom 订阅', 'RSS / Atom feed'), fields: [urlField],
    capabilities: { playback: true, download: true },
    prepare(fields, { allowPrivate }) { return { fields: { url: mediaUrl(fields.url, { allowPrivate }).href }, secret: {} } },
    async search({ source, query, page, signal }) {
      const { response, url } = await openMedia(source.fields.url, { signal, allowPrivate: source.allowPrivate })
      const xml = new TextDecoder('utf-8', { fatal: true }).decode(await readMediaResponse(response, 12 * 1024 * 1024))
      const feed = parseMediaFeed(xml, url)
      const matches = feed.items.filter(item => !query || item.title.toLocaleLowerCase().includes(query.toLocaleLowerCase()))
      return { items: matches.slice((page - 1) * pageSize, page * pageSize).map(item => ({ ...item,
        playback: { mode: item.kind, url: item.url }, downloadUrl: item.url })),
        more: matches.length > page * pageSize, truncated: feed.truncated }
    },
  }
}

function peertube() {
  return { type: 'peertube', title: title('PeerTube 视频站', 'PeerTube server'), fields: [urlField],
    capabilities: { playback: true },
    prepare(fields, { allowPrivate }) { return { fields: { url: baseUrl(fields.url, allowPrivate) }, secret: {} } },
    async search({ source, query, page, signal }) {
      const base = source.fields.url
      const url = new URL(query ? 'api/v1/search/videos' : 'api/v1/videos', base)
      url.searchParams.set('start', String((page - 1) * pageSize))
      url.searchParams.set('count', String(pageSize))
      if (query) url.searchParams.set('search', query)
      const data = await readMediaJson(url, { signal, allowPrivate: source.allowPrivate })
      if (!Array.isArray(data.data)) throw new Error('PeerTube search unavailable')
      const items = data.data.flatMap(item => {
        if (!/^[A-Za-z0-9_-]{4,80}$/.test(item.uuid ?? '')) return []
        let origin
        try { origin = mediaUrl(item.url || base, { allowPrivate: source.allowPrivate }).origin } catch { return [] }
        return [{ id: item.uuid, title: clean(item.name), author: clean(item.account?.displayName || item.account?.name),
          kind: 'video', playback: { mode: 'embed', url: `${origin}/videos/embed/${item.uuid}` },
          externalUrl: `${origin}/videos/watch/${item.uuid}` }]
      })
      return { items, more: Number.isFinite(data.total) ? page * pageSize < data.total : data.data.length >= pageSize }
    },
  }
}

const clientHeader = 'MediaBrowser Client="CordisS", Device="CordisS", DeviceId="cordiss-media", Version="1.0.0"'
const credentials = source => ({ 'x-emby-authorization': clientHeader, 'x-emby-token': source.secret.token })

function mediaServer(type, label) {
  return { type, title: label, fields: [urlField, usernameField, passwordField], capabilities: { playback: true },
    async prepare(fields, { previous, allowPrivate, signal }) {
      const url = baseUrl(fields.url, allowPrivate)
      const username = String(fields.username ?? '').trim()
      if (!username || username.length > 200) throw new TypeError('Username required')
      if (!fields.password && previous?.fields?.url === url && previous?.fields?.username === username && previous?.secret?.token) {
        return { fields: { url, username }, secret: previous.secret }
      }
      if (typeof fields.password !== 'string' || !fields.password || fields.password.length > 1024) throw new TypeError('Password required')
      const response = await readMediaJson(new URL('Users/AuthenticateByName', url), { method: 'POST', signal, allowPrivate,
        headers: { 'content-type': 'application/json', 'x-emby-authorization': clientHeader },
        body: JSON.stringify({ Username: username, Pw: fields.password }) })
      if (typeof response.AccessToken !== 'string' || response.AccessToken.length > 2048 ||
          !/^[A-Za-z0-9_-]{1,128}$/.test(response.User?.Id ?? '')) throw new Error('Media server login failed')
      return { fields: { url, username }, secret: { token: response.AccessToken, userId: response.User.Id } }
    },
    async search({ source, query, page, signal }) {
      const url = new URL(`Users/${source.secret.userId}/Items`, source.fields.url)
      const params = { Recursive: 'true', IncludeItemTypes: 'Movie,Episode,Video,Audio',
        StartIndex: String((page - 1) * pageSize), Limit: String(pageSize), Fields: 'MediaSources' }
      if (query) params.SearchTerm = query
      url.search = new URLSearchParams(params)
      const data = await readMediaJson(url, { signal, allowPrivate: source.allowPrivate, headers: credentials(source) })
      if (!Array.isArray(data.Items)) throw new Error('Media server search unavailable')
      const items = data.Items.flatMap(item => {
        if (!/^[A-Za-z0-9_-]{1,128}$/.test(item.Id ?? '')) return []
        const kind = item.MediaType === 'Audio' || item.Type === 'Audio' ? 'audio' : 'video'
        return [{ id: item.Id, title: clean(item.Name), author: clean(item.AlbumArtist || item.SeriesName || ''), kind,
          playback: { mode: 'server' } }]
      })
      return { items, more: Number.isFinite(data.TotalRecordCount) ? page * pageSize < data.TotalRecordCount : data.Items.length >= pageSize }
    },
    async stream({ source, itemId, kind, range, signal }) {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(itemId) || !['audio', 'video'].includes(kind)) throw new TypeError('Invalid media item')
      if (range && !/^bytes=(?:\d+-\d*|-\d+)$/.test(range)) throw new TypeError('Invalid media range')
      const url = new URL(`${kind === 'audio' ? 'Audio' : 'Videos'}/${itemId}/stream`, source.fields.url)
      url.searchParams.set('static', 'true')
      const { response } = await openMedia(url, { signal, allowPrivate: source.allowPrivate,
        headers: { ...credentials(source), ...(range && { range }) } })
      return response
    },
  }
}

export function registerBuiltinMediaAdapters(registry) {
  const adapters = [bilibili(), audius(), radioBrowser(), rss(), peertube(),
    mediaServer('emby', title('Emby 服务器', 'Emby server')),
    mediaServer('jellyfin', title('Jellyfin 服务器', 'Jellyfin server'))]
  const dispose = adapters.map(adapter => registry.register(adapter))
  return () => dispose.forEach(fn => fn())
}
