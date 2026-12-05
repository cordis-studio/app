# CordisS 身份插件

`@personal-platform/identity-plugin` 是 Cordis `4.0.0-rc.13` 内置身份插件。Node.js 22.13 或以上。依赖以 `package-lock.json` 固定，用 `npm ci --ignore-scripts && npm test` 验证。插件代码不包含 React 或表单/资源表组件的副本。

## 服务器本机初始化

选择专用于身份数据库的本机磁盘目录。数据库首次打开时自动创建 schema；初始化管理员只能从主机终端完成一次，两次并发初始化也只会成功一次。

```sh
node bin/init.js \
  --database /absolute/private-state/identities.sqlite \
  --username admin \
  --permission example:read
```

终端会隐藏密码输入并要求确认，非终端可将一行密码通过标准输入传入。密码至少 12 个字符，UTF-8 编码最多 1024 字节。用户名规则为 ASCII 字母开头，随后可包含 ASCII 字母、数字、`.`、`_`、`-`，最长 64 字符，归一为小写。`--permission` 可重复，用于为首任管理员明确分配需要的业务能力，例如 `actions:discover`。首任管理员只能继续分配其已经持有的能力，首次初始化应提供宿主内置功能的许可清单。身份管理所需四项权限由初始化器加入。启动插件不创建默认用户、密码或绕过认证的身份。

## 后端装配

```js
import identity from '@personal-platform/identity-plugin'
// httpResponse 由宿主提供，插件不依赖宿主源码。
await host.mountPlugin('identity', identity, {
  databasePath: '/absolute/private-state/identities.sqlite',
  origin: 'http://127.0.0.1:3000',
  respond: httpResponse,
})
```

宿主先发布 `platformRoutes` 和 `platformActions`。`origin` 为浏览器实际访问的固定 HTTPS origin，开发可显式配置环回 HTTP。可选 `sessionTtlMs` 默认 12 小时，范围为 1 秒至 7 天。登录时明确选择“记住此设备”会创建有效期 30 天的会话；原有未选择该选项的调用继续使用 `sessionTtlMs`。密码登录、通行密钥挑战和 SSO 流程均使用可选布尔字段 `rememberDevice`，后两者在发起认证时记录选择，不能在完成时更改。退出登录、撤销会话、修改密码及账号停用仍会按原规则撤销相应会话。插件通过 Cordis effect 注册并清理认证和个人资料路由、业务动作及三个 provider。先持有请求中的原始输入，完成认证后传给业务 handler 本次 provider 返回的同一个 principal 实例。UI 序列化出的 principal 只用于展示。

| 服务 | 调用 |
| --- | --- |
| `platformAuthenticate` | `({request}) => principal \| null`，从 Cookie 或 Bearer 解析，非法 Bearer 不退回 Cookie |
| `platformRefreshPrincipal` | `(principal) => principal \| null`，供宿主可信组合层复核内部记录及刷新权限，只接受原始 principal 对象 |
| `platformAuthorize` | `({request,principal,permission,pluginId,actionId}) => boolean`，用当前凭据及权限复核。Cookie 写入须匹配配置 origin |

principal 包含 `{id,kind:'user'|'service',username,groupIds,permissions,credential:{kind:'session'|'api-key'}}`，为不可变的请求级对象。`credential.kind` 只是类型元数据。其它插件消费 principal 及授权接口。会话和 API Key 查询、数据库及摘要留在身份插件；宿主负责从普通插件请求中剥离凭据头。

认证 HTTP 路由位于 `/v1/plugins/identity/`。

| 请求 | 输入 | 输出 |
| --- | --- | --- |
| `POST login` | JSON `{username,password}`，固定 origin | `{principal}`，带 `HttpOnly`、`SameSite=Strict` Cookie，HTTPS 还带 `Secure` 并采用 `__Host-` 名称 |
| `POST logout` | 固定 origin，可选已验证会话 | `{ok:true}`，吊销当前已解析会话并清除 Cookie |
| `GET me` | 可选会话 Cookie 或 Bearer | `{principal}`，匿名时值为 `null` |

个人路由只接受已验证的用户会话，写入必须匹配配置的 origin。对象始终绑定到当前用户。Key 路由还要求 `identity:keys:self` 或 `identity:keys:manage`。

| 请求 | 输入 | 输出 |
| --- | --- | --- |
| `GET me/profile` | 会话 Cookie | `{username,displayName,avatar,cover?,bio?}` |
| `POST me/profile` | `{displayName?,avatar?,cover?,bio?}`，传 `null` 清除该字段。头像接受最多 256 KiB、边长最多 256 px 的 PNG data URL。横幅接受最多 512 KiB、尺寸最多 2048×1024 的 JPEG data URL。简介最多 200 个 Unicode 码点 | 更新后的个人资料 |
| `GET me/profile/visibility` | 会话 Cookie | `{published}`，默认 `false` |
| `POST me/profile/visibility` | `{published}` 会话 Cookie 及固定 origin | 更新后的 `{published}` |
| `POST me/password` | `{currentPassword,newPassword}`，按用户限制验证频率 | `{ok:true}`，保留当前会话并吊销同一用户的其他会话 |
| `GET me/keys` | 会话 Cookie | 当前用户的 `{keys}` |
| `POST me/keys` | `{name,permissions,expiresInDays?}`，有效期可选 7、30 或 90 天，省略或传 0 为永久 | `{key,token}` |
| `POST me/keys/rotate` | `{id,permissions?}`，沿用有效期，过期后返回 `409` | `{key,token}` |
| `POST me/keys/revoke` | `{id}` | 已撤销的 Key 元数据 |
| `POST me/keys/disable` / `POST me/keys/enable` | `{id}` | 更新后的本人 Key 元数据，`disabled` 为布尔值 |
| `POST me/keys/delete` | `{id}` | 删除本人 Key 和关联记录，返回 `{ok:true}` |
| `GET me/keys/:id/usage` | 会话 Cookie；可选查询参数 `limit`（1–100，默认 50）和 `cursor` | `{key,summary:{total,lastUsedAt},events,nextCursor}` |
| `GET me/sessions` | 会话 Cookie | `{sessions:[{id,current,createdAt,expiresAt}]}`，旧会话的 `createdAt` 为 `null` |
| `POST me/sessions/revoke` | `{id}`，目标必须是本人其他有效会话 | `{ok:true}` |

`GET profiles/:id` 返回 `{displayName,avatar,published}`。相关资料由用户在「基础信息」中自行公开。本人及有账户管理授权的会话可以预览未公开资料。关闭公开或禁用账户后，匿名请求返回 `404`。外部页面使用 `#/profile/<UUID>`。横幅和简介保存在本人的私有资料中。API Key 的 `expiresAt` 和会话时间字段均使用毫秒时间戳，永久 Key 的 `expiresAt` 为 `null`。

Key 停用后，新认证和需要重新授权的进行中操作立即失效；启用后恢复，沿用原来的范围和有效期。已经开始执行的操作或已经打开的流不会被强行撤回。已撤销 Key 不能重新启用；过期 Key 也不能启用。撤销、停用和轮换保留其历史；删除立即使凭据失效，并级联删除该 Key 的全部历史，重复删除返回 `404`，请求结束时也不会重新创建记录。使用情况及这些个人操作只允许 Key 所有者的会话访问，即使拥有全局 Key 管理权限也不能通过个人接口访问别人的 Key；原有 Key 权限要求不变。

使用记录中的每个事件为 `{id,time,method,route,status,durationMs}`，时间为请求开始时的 Unix 毫秒，耗时为从请求开始到响应结束的毫秒。正常结束时 `status` 为 HTTP 状态码；连接或流在完成前中断时为 `null`。记录按完成顺序从新到旧分页，`nextCursor` 用于下一页；记录已清理后旧 cursor 返回 `400`。`summary.total` 和 `lastUsedAt` 仅统计当前保留的记录，后者是保留记录中最新的请求开始时间，没有记录时为 `null`。

宿主在已注册插件路由和动作路由上成功认证 API Key 后记录请求，包括权限拒绝、输入错误和服务器错误；未认证的凭据、没有匹配路由或方法、以及不执行认证的公开路由不生成 Key 记录。路由只使用注册模板，已注册的动作执行显示为 `action:<插件>.<动作>`；未知动作保留 `/v1/actions/:id` 模板。不会存储 Authorization、Cookie、Key、请求或响应内容、查询字符串、路径参数或异常内容。记录为尽力而为：审计数据库故障、繁忙、超过 2,048 个同时审计的请求或 1,024 条等待写入时可能丢弃记录，不影响正常请求。每 Key 最多保留 1,000 条、全库最多 50,000 条，只显示最近 30 天；启动、写入和每小时尝试清理过期数据。数据库升级不会为旧 Key 虚构调用记录。

### 管理动作

使用统一动作网关 `POST /v1/actions/identity.<name>`，请求 `{input}`，返回 `{result}`。身份管理需要服务器认证的用户会话和相应能力。所有管理动作均声明 `exposeToAi:false`，领域服务独立拒绝 API Key。动作参数使用稳定错误 `.code` 与 `.status`；网关负责安全映射。

| 动作 | 输入和结果 |
| --- | --- |
| `list-subjects` | `{}` → `{subjects}`，供账户管理与全局 Key 管理选择绑定身份 |
| `create-subject` | `{kind,username,password?,groupIds?}` → subject，服务身份不携带密码 |
| `update-subject` | `{id,groupIds?,disabled?,password?}` → subject |
| `list-groups` | `{}` → `{groups}`，供账户管理与用户组管理 |
| `create-group` | `{name,permissions,description?}` → group |
| `update-group` | `{id,name?,permissions?,description?,disabled?}` → group |
| `list-keys` | `{}` → `{keys}`，限本身份或显式授权管理范围 |
| `create-key` | `{name,subjectId?,permissions}` → `{key,token}` |
| `rotate-key` | `{id,permissions?}` → `{key,token}`，只接受原有 scope 的子集 |
| `revoke-key` | `{id}` → key 元数据，重复撤销返回同一结果 |

能力 `identity:subjects:manage`、`identity:groups:manage`、`identity:keys:self`、`identity:keys:manage` 可组合。群组授予精确 capability ID，多组取并集。列表和 Key 动作使用 provider 内部派生的复合门，principal 和用户组只显示实际分配的权限。组和身份变更只能在操作人已拥有的权限内执行，并且至少一个启用的用户须同时保有账户与用户组管理权限。账户禁用吊销其会话和 Key，重启账户需要新会话和 Key。密码重置吊销会话。Key 只接受绑定身份及签发人拥有的业务能力，不支持 `identity:` scope。账号、用户组降权会永久收窄已签发 Key，恢复用户组权限也不会再次扩大旧 Key。Key 还固定签发时的组成员资格，之后只会剔除退出的组，用于对接资源共享 ACL。直接授予绑定身份的资源共享仍由资源插件负责。Key 密钥仅出现在创建和轮换的响应中。

group 包含 `{id,name,permissions,description,disabled}`：简介默认为空，最长 200 个字符；停用状态默认为 false。停用组保留成员关系，但不参与权限和组资源授权。重新启用可恢复此前只是因停用而暂停的授权，仍受每个 Key 签发时权限和组成员范围的上限约束；停用期间签发的 Key 不会取得该组。显式移除权限或成员关系仍会永久收窄 Key。

## 资源授权

`authorizeResource({principal,permission,resource:{owner,grants},pluginPermission,pluginPermissions})` 要求 principal 有能力，并且拥有资源或有显式共享。`owner` 是 `{kind:'user'|'service',id}`。每条共享是 `{kind:'user'|'service'|'group',id,permissions}`，由资源拥有插件保存和提供。`canInvoke` 可用于没有资源记录的调用。宿主所持有的调用插件授权是独立检查；路由的 `pluginId` 标识资源处理器，不应误当成调用插件身份。维护资源的插件选择可信的 owner/grants，并负责新建数据、调整共享及将这些检查放在读写线上。

## 浏览器装配

从 `@personal-platform/identity-plugin/browser` 导入 `createIdentityViews`。浏览器宿主提供 React、Button、图标、统一动作调用器及 `shared` 组件，包括 `ResourceTable`、`SchemaForm`、`StatusMessage`、`ConfirmAction`、`Tabs`、`TabsList`、`TabsTrigger` 和 `TabsContent`。返回的 `IdentityPage` 管理账户及用户组，`PersonalPage` 管理当前用户的资料与 Key，`SignIn` 供宿主的登录界面挂载。宿主将 `PersonalPage` 放在侧栏底部入口，并在公开资料路由调用 `PublicProfilePage({ subjectId })`。引入 `@personal-platform/identity-plugin/identity.css` 使用宿主语义主题。浏览器接受 PNG、JPEG 或 WebP 本地头像，裁成方形 PNG 后提交。账户及用户组页使用宿主 action client。个人页使用同源 session API，退出详情后清除一次性密钥。

浏览器入口同时导出 `identityMessages`，包含 `zh-CN` 和 `en` 两套词条。宿主将 `messages: identityMessages` 注册到同一个 locale store 下的插件 scope，并把返回 `{locale,t,formatNumber,formatDateTime}` 的 `useTranslation` 传给页面工厂。该 hook 订阅宿主语言变化，切换时保留未提交表单、筛选及确认框状态。管理页标签使用 `moduleTitle`，我的入口和页面使用 `personal`。单独挂载页面时可省略 hook，文案采用固定的中文目录。

## 持久化及异常

`src/database.js` 使用 `node:sqlite` 本地 schema version 10，在事务内迁移 version 1–9 数据库，资料可见性默认私有。已有安装升级时，为一个现有身份管理员创建仅含 `dashboard:manage` 的独立用户组，其他账号及既有 API Key 不自动获得此权限。创建和所有权限变更在 SQLite 事务内执行。将数据库保存在有可靠 SQLite 锁语义的本机磁盘上，不把厂商 FUSE 数据池当默认位置。初次创建文件为 `0600`，新建父目录为 `0700`。用专用 `application_id` 和 `user_version` 识别自己的格式，其他数据库及不支持的 schema 版本会拒绝启动。请使用可信且其他系统账户无写权限的父目录。数据库保存 scrypt（随机盐）密码验证器及 256 位随机凭据的 SHA-256 摘要。数据库备份属于主机管理员，需同等文件保护。登录速率限制按 HTTP socket 地址计数并限制并发，反向代理环境下来自同一代理的连接共用额度。

权限变更面对新请求立即生效，存储在异步密码 KDF 后写入前重新确认权限。浏览器会话和 API Key 跨宿主重启持久化，期间可以撤销。所有部署、真实设备、公开注册与发布工作由宿主项目管理。
