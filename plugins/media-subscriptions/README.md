# 影音来源

此插件支持多个影音来源，不对来源数量设置业务上限。用户可添加多个同类型来源，设置是否启用，以及是否共享给已登录的平台用户。只有创建者可编辑或移除来源；共享会允许其他用户通过该来源搜索和播放。宿主的插件状态容量和服务器资源仍然适用。媒体服务器令牌保存在宿主加密的插件状态里，列表和搜索结果不返回该令牌；编辑密码时留空保留已有凭据。公开播放器和 RSS 附件 URL 由各来源提供，可能包含来源自己的访问参数，并会交给有权访问该来源的用户。

通过影音页头的添加按钮进入来源创建页，通过来源管理中的菜单进入编辑页。表单使用宿主面包屑和保存、取消、重置操作；离开未保存的表单时可以保存、放弃或继续编辑。搜索词、来源筛选和页码可在刷新及前进／后退时恢复；URL 只包含页面状态和来源 ID，不包含表单草稿或密码。

目前内置的来源类型：

- 哔哩哔哩：通过站外播放器播放公开视频；搜索使用网站自身的非官方接口，可能限流、风控或变更。也可在搜索框直接粘贴 B 站视频链接或 BV 号，通过官方播放器打开。无法保证所有视频或区域都能播放。
- Audius：公开音乐搜索和播放。个别曲目可能受上游授权或可用性限制。
- 网络电台：通过 Radio Browser 查找电台，默认浏览其中国区目录；音频由各电台提供，个别线路可能失效或受浏览器限制。
- PeerTube：添加服务器地址，搜索或浏览该站可见的视频，通过站点播放器嵌入；站点可限制嵌入。
- RSS / Atom：添加影音订阅地址，读取 `audio/*`、`video/*` enclosure，支持播放和交给下载插件。当前解析器每个源最多读取 150 个不同附件，单次响应最多 12 MiB。
- Emby / Jellyfin：添加服务器地址、用户名和密码。登录后只保存令牌，不保存密码；内容经用户授权的会话访问，媒体流通过宿主转发，不向浏览器暴露令牌。登录地址发生跨来源跳转时，请填写最终服务器地址。按原文件格式直放，是否能播放取决于浏览器支持的编码；当前不提供转码。

管理员可添加家庭网络或 HTTP 来源。其他用户添加来源时需要公开 HTTPS 地址；服务端会对非管理员添加的地址验证解析结果，并对重定向逐次检查。当系统返回代理虚拟 IP 且配置了本地 HTTP 代理时，插件会向 Cloudflare DNS 查询目标域名，将得到的公网地址固定到代理连接中并校验目标证书；无法确认公网地址时拒绝连接。服务器禁用、访问中断、站方限制和格式不兼容应按实际情况显示失败；不要把搜索到的条目理解成有权下载或对外再分发。B 站、Audius 和 Radio Browser 的固定接口域名可使用进程配置的本地 HTTP 代理。

旧版本插件设置中的单一 `feedUrl` 以只读共享来源继续展示，仍在插件设置中编辑。新来源不改变该设置。安装包的版本升级通过插件管理器更新，以保留已安装设置和加密状态。

## 扩展来源类型

本插件发布后端服务 `media-sources@1.0.0`。可信插件可在清单中声明 `"requires": { "media-sources": "1.0.0" }`，再在 `setup` 中通过 `ctx.service('media-sources')` 注册适配器。示例：

```js
import { defineServerPlugin } from '@cordiss/plugin-sdk/server'

export default defineServerPlugin({
  id: 'example-media-source',
  setup(ctx) {
    const registry = ctx.service('media-sources')
    ctx.effect(() => registry.register({
      type: 'example-media',
      title: { 'zh-CN': '示例影音', en: 'Example media' },
      fields: [{ name: 'url', type: 'url', label: { 'zh-CN': '地址', en: 'Address' }, required: true }],
      capabilities: { playback: true, download: false },
      prepare(fields) { return { fields: { url: fields.url }, secret: {} } },
      async search({ source, query, page, signal }) {
        // 使用 source.fields、query、page 和 signal 查询自己的服务。
        return { items: [], more: false }
      },
    }))
  },
})
```

`register` 返回移除函数；插件停用时 `ctx.effect` 调用它，已有来源配置保留，恢复提供者后可继续使用。`type` 在运行时唯一。字段类型为 `text`、`url` 或 `secret`；`prepare` 接收 `{ previous, allowPrivate, signal }`，必须返回可 JSON 序列化的 `{ fields, secret }`，密码不应放进 `fields`。`search` 返回 `{ items, more }`，每个条目至少包含 `id`、`title` 和 `kind`（`audio` 或 `video`），可提供 `author`、`externalUrl`、`downloadUrl`，以及 `playback: { mode: 'audio' | 'video' | 'embed', url }`。平台会验证对外链接；`secret` 不会出现在来源列表。适配器使用带身份的来源配置之前，统一入口会检查请求用户是否有权访问。

适配器作为可信同进程代码运行，应遵守宿主授权、来源站点规则与用户授权范围。`prepare` 中的网络请求应使用传入的中止信号，避免把凭据写入日志或 URL。源管理、账号隔离和来源列表由本插件承担；适配器负责其来源特有的验证、查询和播放数据。
