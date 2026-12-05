# CordisS 私密空间插件

同一账号可以创建多个平级的私密空间，每个空间使用独立密码和恢复码。网页先打开第一个空间，再长按「锁定」约 650 毫秒，或让它获得焦点后按 Shift+F10 或菜单键，打开其他空间的密码页。此处可以输入目标空间的密码或创建新空间。页面刷新、离开和锁定会结束当前页面的解锁状态。可信客户端通过 `createVaultClient({ request }).unlockSpace(password, { signal })` 直接选中目标空间。

创建和解锁默认用数字键盘，可设置六位数字 PIN，也可切换到键盘输入长密码。六位 PIN 的取值空间有限，在密文被复制的情况下，较长的随机密码更能抵御离线猜测。解锁后的加密文件及文件夹使用公共文件网格和列表。文件夹可通过桌面双击、键盘 Enter 或触屏点击打开。剪切、粘贴和拖放用于在同一解锁层内移动条目。

解锁后可在工具栏选择「闲置自动锁定」。支持 5、15 或 30 分钟，默认关闭，浏览器只保存时长偏好。到期会锁定当前浏览器页上的已解锁空间，并复用手动锁定的操作中止流程。

## Agent 的 HTTPS 上传入口

Host 在私密空间插件注册 `/v1/plugins/private-vault/agent` 路由，公开的请求与领取流程参考 [RFC 8628 的跨设备用户授权方式](https://www.rfc-editor.org/rfc/rfc8628.html)，具体字段使用[本插件的 HTTP 契约](handbook/openapi.json)。调用端按[上传 Skill](handbook/SKILL.md)使用普通 curl。专用授权页只加载第一方代码，由个人账号会话确认。空间密码在浏览器验证，只交给 NAS 本次授权独立派生的写入材料。用户选择普通 HTTPS 上传，NAS 的入口代理必须关闭请求体磁盘缓冲。

服务端同时校验传输、请求有效期、会话和插件权限，在内存中持有限时写入材料。每个已受理文件绑定自己的请求 ID、原空间和字节数。密文块、认证的文件记录和收件目录通过同一对象存储事务提交。浏览器再次列目录时只合并加密文件元数据，文件块留在原位置。版本冲突时重读并重试；重复接收根据文件 ID 去重。服务器重启后待批准请求和 token 失效，已提交的文件独立保存在账号的私密空间对象存储。

## 本机运行

需要 Node.js 22.12 或以上。进入本目录执行以下命令。

```sh
npm ci --ignore-scripts
npm test
npm run demo
```

演示绑定 `127.0.0.1`，终端输出随机本机端口。它使用每次启动时新建的合成身份和内存密文存储，进程退出后数据消失。请用合成文件和演示密码。完整的 Chromium 测试使用已安装的 Chrome 和临时浏览器配置；自定义路径可用 `VAULT_TEST_CHROME`，无兼容浏览器时该项跳过。

## 模块及归属

| 文件 | 归属与入口 |
| --- | --- |
| `server.js` | 插件后端。默认导出 Cordis 组件，`createVaultActionHandler` 是动作和网页路由共用的密文处理器。 |
| `protocol.js` | 插件两端共用的动作、标识、大小限制与编码约定。 |
| `client.js`、`crypto.js`、`index-tree.js` | 浏览器业务。使用宿主请求客户端和 Web Crypto，处理解锁、恢复、加密目录索引、上传事务和逐块下载。 |
| `browser.js`、`vault-page.js`、`messages.js`、`vault.css` | 插件浏览器组件、私密交互及界面词条。React 和翻译运行时来自宿主。 |
| `demo/`、`demo-storage.js`、`test/` | 本机演示或测试 fixture，包含模拟宿主、共享控件适配、合成身份和临时存储。插件包内容不含这些文件。 |

## 宿主集成

后端以插件 ID `private-vault` 加载默认导出。其 Cordis 依赖为 `platformActions`、`platformRoutes`、`platformVaultStorage`。注册的动作是 `private-vault.objects`，要求 `private-vault:use`，`exposeToAi:false`。浏览器走受保护的 `POST /v1/plugins/private-vault/objects`，顶层 JSON 为操作对象，响应是直接操作结果。宿主为该路由设定 3 MiB 的 JSON 请求上限。网页走已有同源 session、Origin 检查和按请求授权。处理器只接受经过认证的用户 session。宿主不得将此动作通过 AI bearer 通道发现或分派。

存储 provider 版本为 `{version:1, open({ownerId,principal,signal})}`。认证服务决定 `principal`，`ownerId` 等于其主体 ID。宿主把受信任的插件 grant 绑定到 provider，由统一存储同时校验用户对私密空间命名空间的读、写、删除权限和插件 grant。传入请求的 `principal`、`signal` 保持原值。租约及清理由存储负责。原子方法契约如下。

| 方法 | 语义 |
| --- | --- |
| `get(id)` | 当前账户的已提交对象或 `null`。对象含 `data: Uint8Array` 和不透明字符串 `version`。 |
| `begin()` | 新建账号内的暂存事务，返回不透明事务标识。 |
| `stage({transaction,id,data})` | 保留额度并暂存新对象。对象提交前不可读。客户端传输失败后中止事务，存储可以拒绝重复暂存。 |
| `commit({transaction,id,expected,data,remove})` | 一次提交中检查 head 的版本、写入 head、公布暂存记录并按需移除旧块。`expected:null` 仅在 head 不存在时成功。返回新版本。 |
| `abort(transaction)` | 幂等丢弃未提交事务。已提交对象留存。 |

存储隔离到请求账户及插件命名空间，包含并发配额、暂存事务的失活回收和重启恢复。处理器没有磁盘路径、共享当前用户或枚举密文地址的接口。插件停用撤销注册并使旧请求失效，数据生命周期归存储。已进入存储的提交遵守原子性；provider 若支持中止，在开始写入前检查信号。返回错误码受限，不向调用方暴露内部错误文字。

浏览器宿主以相同 ID 加载 `@personal-platform/private-vault/browser`。由 Cordis 注入以下接口。

- `platformPages.register({label,component})` 注册授权页面，宿主负责权限投影、卸载和身份切换。登出、用户变更或移除授权时卸载页面；下一用户挂载前不得复用现有解锁会话。
- `platformHttp.post('objects', input, {signal})` 使用宿主已存在的 scoped 请求客户端，按插件 ID 解析相对路径，使用同源 session，接受取消，返回解析后的操作结果。
- `platformUI.fileUI` 提供宿主的共享文件视图、文件图标、选择和上下文菜单。Vault 独占会话内的文件数据和操作。每层解锁后单独维护内存剪贴板，退出时清空。条目含 `id,kind,name,parentId,modifiedAt`，文件另含 `type,size`。
- `platformUI.Feedback({kind,children})` 提供可访问的 `status` 或 `error` 反馈。

浏览器定义在 `messages` 声明 `zh-CN` 和 `en` 两种语言的 `vault.*` 词条。宿主登记定义后通过 `platformI18n.scope()` 提供同一个作用域，页面订阅该作用域。导航的 `label:{key:'vault.title',fallback:'私密空间'}` 也在同一作用域解析。宿主应保持已经挂载页面的组件类型和 key，在语言改变时保留当前解锁会话。组合层也可以通过 `createVaultBrowser({ useTranslation })` 显式注入共享 hook。旧 fixture 可传入模块导出的 `useDefaultVaultTranslation`，独立渲染的 `VaultPage` 同样采用固定中文兼容值。用户文件名、密码、恢复码及内部错误数据不会传入翻译函数。

主体模型或共享注册形式不同的宿主应在组合层建立适配。本插件把索引和文件数据保留在它自己的浏览器页；CLI、MCP 和其他插件没有自动获得解锁态。复用控件的宿主应避免把文件名、解锁状态或共享请求输入发往遥测、普通搜索或持久缓存。

## 解锁层的目录接口

- `layer.list(parentId = null)` 列出直接子项。`null` 表示根目录，其余 ID 必须对应当前层的文件夹。
- `layer.mkdir(name, parentId = null)` 创建空文件夹。`layer.upload(file, { parentId, signal } = {})` 上传单个文件。省略 `parentId` 沿用旧版根目录上传行为，允许与其他根目录文件同名；显式指定目录（含 `null`）时拒绝同级同名条目。比较名称时使用 Unicode NFC 并区分大小写，显示时保留原名称。新路径名称禁止路径分隔符和 `.`、`..`。
- `layer.move(id, parentId = null)` 和 `layer.moveMany(ids, parentId = null)` 原子移动同层条目，保留 ID、子目录及文件密文。目标重名或形成循环时拒绝整个操作。选中的后代随同被选中的祖先移动。
- `layer.remove(id)` 原子移除文件或整个目录树及其块。一次提交最多删除 4096 个块，超过上限时先分批删除子项。`layer.download(id)` 仅接受文件。
- `layer.uploadTree(sources, { parentId = null, signal } = {})` 整体导入目录树并返回新增的顶层条目。目录描述为 `{ kind: 'directory', name, children: [...] }`，空目录使用 `[]`。文件描述为 `{ kind: 'file', name, openFile: async ({ signal }) => file }`。回调按需打开、接收同时受调用方和解锁生命周期控制的信号，并返回名称一致且支持 `slice().arrayBuffer()` 的 File 或等价对象。索引、空目录及所有文件块共用一次版本检查提交，调用方收到成功后才能依据自己的来源快照发起条件删除。取消、并发冲突或提交结果不确定时应保留来源。

## 密文协议与恢复

Wire 操作为 `get {id}`、`begin`、`stage {transaction,id,data}`、`commit {transaction,id,expected,data,remove?}` 和 `abort {transaction}`，均需提供 `op` 字段。普通 ID 为 32 字节表示成 64 位小写十六进制，`root` 是当前账户的外层入口。密文 `data` 使用无填充的规范 base64url，上限 2 MiB 解码后字节。一次提交最多移除 4096 个块。读取返回 `{data,version}` 或 `{object:null}`，开事务返回 `{transaction}`，提交返回 `{version}`，暂存和中止返回空对象。可识别的异常返回 `{error}`，例如版本冲突 `conflict` 和容量不足 `capacity`。

封套和分块使用 V1 的 Web Crypto 格式，索引版本位于密文内。

- 每层生成独立 256 位随机主密钥和索引地址。密码用 PBKDF2-HMAC-SHA-256 派生 AES-256-GCM 包装密钥，使用 16 字节随机盐和 600,000 次迭代。新密码至少 12 个 Unicode 码点、至多 1024 个 UTF-8 字节，不做自动裁剪或归一化。新版创建及恢复时检查密码是否已经用于同账号其他空间。六位数字 PIN 同样受支持。
- 每层恢复码以 `CV1-` 加 32 字节随机秘密的 base64url 表示，独立包装同层的主密钥和索引地址。恢复验证对应密钥后原子更换密码槽，保留主密钥、索引地址和原恢复码。因此恢复外层不会改变已有内层地址。网页的其他空间恢复操作位于首个空间之后的入口。
- AES-GCM 使用独立随机 96 位 IV、128 位标签。封套分别绑定槽用途和 head ID。HKDF-SHA-256 区分内层 head 地址、索引密钥和每文件密钥。旧版第二个空间沿用原本派生的 head；添加的更多空间使用随机 head。普通文件索引只包含本空间的文件树。
- 跨设备的入口以首个封套中稳定的随机恢复槽作为账号命名空间盐，使用 PBKDF2 和用途隔离的 HKDF 派生查找地址及 AES-GCM 密钥。每个加密入口只指向规范封套；客户端还要用输入的密码验证该封套和索引。创建和改密将入口、加密版本记录与封套一起按版本提交，改密时删除旧密码入口。旧版第二个空间首次在原入口验证成功后登记，原封套字节及文件对象保持原样。
- 文件以 1 MiB 明文块处理，单文件协议上限 4 GiB，索引明文上限 1.5 MiB，另受平台容量及事务暂存上限约束。V1 平面索引的文件按根目录读取，原有 ID、同名文件和加密块继续可用。首次写入文件夹时在原位置原子写入 V2 索引。V2 额外记录条目类型和父目录 ID，支持空目录。只含根目录文件时继续写 V1。旧客户端只能打开 V1 索引。
- 条目名、父子关系、MIME、时间、总长度、块 ID 和顺序均位于认证加密的索引内。每块认证数据绑定文件 ID、块 ID、序号、精确块长度及文件总长度。读取逐块验证，支持中止。文件目标使用有原子提交语义的文件保存流，或大小上限 64 MiB 且验证完成后才触发的 Blob 下载。
- 制作备份时保存一致的账号/命名空间映射及所有已提交对象。恢复码需独立离线保存。提交成功但响应丢失时，客户端尝试读回并确认完全一致的密文版本。已经完成的提交在锁定后仍然生效。若浏览器在收到或保存恢复码前被关闭，无法凭服务端密文重新显示同一恢复码。密码和恢复码都遗失时，没有管理员解密或重置密钥路径。

算法与浏览器接口参考 [W3C Web Cryptography API](https://www.w3.org/TR/webcrypto/) 和 [OWASP Password Storage Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)。

## 保密边界与验收

可信浏览器及可信交付代码前提下，服务器持有密文，外层日常界面不会出现内层线索。服务端仍能观察账号访问、对象体积与数量、时间、配额和备份变化。掌握外层密码和程序实现的人能够计算内层入口地址并尝试确认其存在。弱密码可离线猜测。恶意宿主可修改浏览器交付代码，回滚旧密文或拒绝响应。浏览器或主机失陷、历史快照、流量分析、密文回滚检测、可信否认和磁盘取证不可发现性均在当前保护范围之外。浏览器的内存释放属于尽力而为；已授权的系统剪贴板和下载目标由使用者控制。

本机自动验收覆盖两层隔离、错密码及错恢复码、独立恢复、分块交换/篡改/截断、上传中断和竞争、提交回执丢失、配额及暂存回收、权限拒绝、卸载、真实 Chromium 手势与键盘、文件下载、删除确认、静默刷新与页面重载锁定。浏览器自动化走 Blob 保存；原生保存对话框、Safari、生产文件系统和真实 NAS 需其各自实际环境验证。

## 文件菜单导入

个人文件位置的「移动到私密空间」先输入目标空间自己的密码。支持文件及目录条目；目录作为单个加密 PAX TAR 文件保存，包含空目录与相对层级，不会成为私密空间内可浏览的原生目录。外部位置、路径栏、超过 64 MiB（含归档开销）、512 个条目或 32 层子目录不支持。

导入仅使用现有个人文件列表、内容读取和私密空间密文接口。密文请求附带 `expectedPrincipalId`，以拒绝浏览器会话切换后仍在途的旧账号操作；它不是授权凭证。提交前重列来源清单，提交后解密回读、逐字节核对；两次清单读取不是服务端一致性快照。现有回收站接口不支持原子化地校验整个来源子树，因此该入口明确是**保留原件的加密复制**。取消、失败或验证不确定均不会删除来源；如果提交结果不确定，应先检查私密空间再重试。
