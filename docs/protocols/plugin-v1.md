# CordisS 插件协议 v1

本页对应使用 Node.js 22.12 或以上、上游 `cordis@4.0.0-rc.13` 的 CordisS 本地宿主。插件采用 ESM 包，导出具有 `apply(ctx, config)` 的 Cordis 组件。`inject` 列出必需服务。可选的 Standard Schema v1 `Config` 返回 `{ value }` 或 `{ issues }`，宿主将校验后的 `value` 传给 `apply`。

后端和浏览器有各自的 Cordis 上下文。当前插件以宿主进程权限执行，应加载可信的插件包。插件通过公开服务访问身份、存储、路由和任务能力，开发测试使用合成数据与临时目录。

## 后端加载和生命周期

在宿主侧用 `await host.mountPlugin(id, component, config)` 加载一个 Cordis 组件。`id` 是宿主分配的稳定、小写字母数字标识，可以用连字符分隔。命名空间以该 `id` 为准。成功后返回可等待的卸载函数。配置无效、依赖缺失和重复注册会使加载失败。路由和动作只在所属组件激活后可用，卸载回收注册。其他外部资源用 `ctx.effect` 返回清理函数。

宿主使用同一入口加载内置插件和独立 ESM 包。下列示例从已安装的包导入插件。

```js
import libraryDemo from '@personal-platform/library-demo-plugin'

const unmount = await host.mountPlugin('library-demo', libraryDemo, { fiction: 7 })
// 通过已授权的 HTTP 客户端调用 library-demo.count。
await unmount()
```

## 后端 HTTP 路由

依赖 `platformRoutes` 的插件可调用 `ctx.platformRoutes.register(relativePath, access, handler)`。路径由一个或多个小写字母数字及连字符组成的段以 `/` 分隔。宿主提供 `GET /v1/plugins/{pluginId}/{relativePath}`，调用 `handler(request)` 并把返回值编码为 JSON。注册时声明 `{ public: true }` 或 `{ permission: 'example:read' }` 其中之一。未激活、卸载或未注册的路由返回 `404`。受保护路由由宿主解析当前请求的身份，再调用 `platformAuthorize({ request, principal, permission, pluginId })`。身份无效返回 `401`，授权被拒绝时返回 `403`，授权提供者不可用时返回 `503`。

## AI 动作

依赖 `platformActions` 的插件可在 `apply` 中注册经宿主授权的业务动作。插件在每个动作上选择是否开放给 CLI 和 MCP。

```js
ctx.platformActions.register('count', {
  exposeToAi: true,
  permission: 'library-demo:read',
  title: 'Count sample library records',
  description: 'Count synthetic records on all shelves.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  outputSchema: {
    type: 'object',
    properties: { count: { type: 'integer', minimum: 0 } },
    required: ['count'],
    additionalProperties: false,
  },
  readOnly: true,
}, () => ({ count: 3 }))
```

| 字段 | 契约 |
| --- | --- |
| `name` | 插件内唯一的短名。动作 ID 由宿主生成为 `{pluginId}.{name}`，两段各限 31 个字符，使用小写字母数字和分隔用连字符。 |
| `exposeToAi` | 显式布尔值。`true` 表示 API Key 可以发现和执行，`false` 用于同源浏览器会话。 |
| `permission` | 动作所需权限，最多 128 个字符，由冒号连接两个或更多小写词段。各段以字母开头，可含数字和分隔用连字符，例如 `library-demo:read`。发现与执行均以请求身份和 Key scope 为准。 |
| `title`、`description` | 面向调用者的非空标题和业务描述，分别最多 120 和 1000 个字符。说明动作的用途及实际影响。 |
| `inputSchema`、`outputSchema` | JSON Schema 2020-12，每份序列化后最多 16 KiB，根类型为 `object`，引用限于文档内部。用 `additionalProperties: false` 声明封闭对象。 |
| `readOnly` | 是否为只读动作。业务实现必须与声明一致。 |

宿主在执行业务函数前校验参数，调用时传入 `{ input, principal, reauthorize, signal }`，并在响应前校验结果。`principal` 来自当前请求的认证结果。身份由宿主认证，调用参数可以提供待访问的资源 ID。业务代码按请求检查调用者是否有权操作该资源。排队后执行或再次触发副作用时，先调用 `await reauthorize()`。该检查重复认证、凭据类型、同源条件和该动作的权限，拒绝时返回 `false`。资源访问仍由业务处理函数验证。HTTP 连接提前关闭时，宿主的 `signal` 会中止，可传给本次读取使用的驱动。服务端成功入队的工作使用任务或插件的生命周期信号。

宿主的身份组件提供 `platformAuthenticate({ request, credential })` 和 `platformAuthorize({ request, permission, principal, pluginId, actionId })`。认证失败返回 `null`，成功结果包含 `id`、`kind`（`user` 或 `service`）、`credential.kind`（`api-key` 或 `session`）和 `permissions`（数组或 `Set`）。动作入口将预期凭据类型作为 `credential` 传入，普通路由可能省略。对于 Key，`permissions` 取所属身份权限与当前 Key scope 的交集。宿主将原身份和动作信息传给 `platformAuthorize`，由它核对有效 scope 和组合授权并返回布尔值。动作发现时先检查 `actions:discover`，此次策略检查的 `pluginId` 与 `actionId` 为 `undefined`。各动作的策略检查收到所属插件 ID 和完整动作 ID。业务处理函数接收身份提供者签发的同一 `principal` 对象，支持身份服务重新验证关联凭据。提供者应保持该对象只读，不附带 Key、会话 token 或验证摘要。宿主将原 HTTP 请求保留在传输层。API 端点、返回格式和 CLI/MCP 用法见 [AI 动作协议 v1](ai-v1.md)。

## 身份来源绑定

> 本节的多来源、双监听器和身份 schema v12 是尚未合入当前 NAS 版本的候选契约。当前版本使用单一 Host 入口及受信 HTTPS 代理证明，身份 schema 为 v11；以下配置字段和会话隔离行为不能用于描述现网。

身份插件的多来源配置由宿主提供 `origins`（完整的 canonical origin 数组）和同步的 `resolveRequestOrigin(request)`。宿主按实际 listener 或隔离的可信代理通道确定外部传输，再核验唯一的 Host 和端口，将精确 origin 绑定到原始请求及其受限插件请求视图；不能由调用方的 `Origin`、`Forwarded` 或 `X-Forwarded-*` 声明传输安全性。未经允许、无法证明传输或请求不一致时返回 `null` 并拒绝。宿主为插件路由 handler 的第二个参数注入只读 `trustedOrigin`，身份路由同时核对此值与请求视图的 resolver；未提供或不匹配时拒绝。反向代理终止 TLS 时，后端必须有不可绕过或伪造的隔离入口，宿主和代理共同保证绑定关系。

`passkeyOrigins` 必须是已配置来源中由宿主明确允许的 HTTPS 主机名子集；身份插件另检查 IP、有效域名和公共后缀，并按完整 origin 隔离挑战、按 RP ID 隔离公钥。它不推断客户端是否信任证书：证书和可信 TLS 终止由部署保证，浏览器仍需验证证书并满足安全上下文。HTTP（包括 localhost）和 HTTPS IP 的 Passkey 一律不可用。`oidcOrigins` 是明确准备对应提供商回调的来源子集，多来源配置默认为空；未选中的来源不显示提供商且不接受 SSO 启动。每个选中来源必须单独配置和验证提供商接受的精确回调。

身份 schema v12 将新会话绑定到完整来源，Cookie 名也包含来源摘要，防止同主机不同端口互相覆盖；OIDC 绑定 Cookie 同样按来源命名。宿主仅在身份 OIDC 回调的受限请求视图中转交匹配 `(?:__Host-)?cordiss-oidc-[A-Za-z0-9_-]{22}=` 的 Cookie。旧会话缺少来源证明，任何新来源均不能使用，需重新登录；身份、用户组、Key、Passkey 公钥与 SSO 关联数据保留。HTTP 上传输的密码、会话和页面揭示的凭据仍可被网络观察者读取。`allowLegacyLoopbackOrigin` 仅用于显式受控的回环开发／测试环境，不适用于 LAN 或生产代理，且不能在此模式启用 Passkey。

领域错误可通过 `Error` 实例的 `code` 和 `status` 表达。宿主只映射版本化动作协议认可的组合，并只发送稳定的符号码。未识别的异常返回 `internal_error`。

## 浏览器贡献

浏览器组件由浏览器宿主单独加载。`platformDashboard.register({ label, endpoint, read, sidebar })` 注册模块入口，`endpoint` 是所属插件下可读取的单段相对端点，`read(payload)` 负责解析显示所需的字段，`sidebar` 默认 `false`。`platformActivity.registerFooterEntry({ id, label, icon, onActivate })` 注册活动栏底部入口，`icon` 可选。这两项注册均随组件卸载移除。浏览器贡献使用宿主的共享 React 运行时，参见 [当前工作区示例](../../plugins/example/)。

插件可在浏览器定义上提供 `messages`，按 `zh-CN` 和 `en` 分组，每组使用扁平键值表。两个注册接口的 `label` 均支持普通字符串或 `{ key, fallback }`。宿主在显示时用当前插件词条解析 `key`，语言切换时同时更新现有入口。独立 Browser SDK 的菜单和设置面板也使用同一种标签格式。

需要在组件中渲染词条时，在 `inject` 中声明 `platformI18n`，并在 `apply` 中调用 `ctx.platformI18n.scope()`。读取顺序是当前语言、宿主默认语言、调用方提供的后备文案、词条键。可用 `@cordiss/plugin-sdk/browser` 的 `useBrowserI18n(scope)` 订阅宿主语言，取得 `locale`、`t()` 和基于 Intl 的数字、日期和相对时间格式化方法。插件停用时，宿主回收其词条和订阅。

## 独立包验收

[独立只读插件](../../examples/readonly-plugin/)可以单独执行 `npm pack`。从宿主根运行 `node --test test/standalone-plugin.test.js`，验收会把包安装在临时目录，然后经过宿主 HTTP 入口测试配置、权限、Schema 和卸载。
