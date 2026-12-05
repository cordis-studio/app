# CordisS（Cordis Server）

CordisS 是本地运行的插件化自托管平台。后端和浏览器使用独立的 Cordis 上下文，共享插件协议。浏览器使用 React 与 shadcn/ui。当前版本针对 Node.js 22.13–22.x 和 Cordis 4.0.0-rc.13。

Linux 与 NAS 的原生和容器部署方式见 [Linux 部署说明](docs/linux-deployment.md)。

在运行中的 CordisS 打开 `/docs/`，默认浏览给人看的使用指南。把同站点的 `/docs/ai/` 发给 agent，即可直接读取 AI 接入文档与 Skill 的原文链接。对应的结构化目录是 `/docs/ai/index.json`。全部资料仍可通过 `/docs/raw/` 和 `/docs/index.json` 获取。插件的登记方式见[为服务登记文档](src/handbook/publishing.md)。

原创代码与文档采用 [CordisS 非商业使用许可](LICENSE.md)：允许非商业使用、修改和部署；商业用途及有偿代部署、托管等服务须获得相关权利人的书面授权。各权利人保留自行使用及另行授权其作品的权利。另有许可标记的第三方材料按其原有许可使用。

## 启动与创建账号

```sh
npm ci --ignore-scripts
npm run account:init -- --username admin
npm start
```

初始化命令提示输入首任管理员密码，输入不回显。应用默认打开在 <http://localhost:3000>，未登录时直接显示居中的登录表单。图标栏底部的头像打开「我的」，其中可以编辑个人资料和管理个人 API Key。获授权的用户从「设置 → 身份与权限」管理账号和用户组。各插件按当前账号权限在桌面的图标栏或手机底部导航中提供独立入口。应用数据持久化到项目的 `data/`，可通过 `CORDISS_DATA_DIR` 切换数据目录。停止本机服务用 `Ctrl+C`。

安装时使用 `--ignore-scripts`，以保留经过完整性校验的纯 JavaScript SFTP 依赖；部分系统若自动编译原生扩展，会使 SFTP 功能因完整性检查而不可用。

在运行 CordisS 的电脑上忘记账号密码时，可以运行 `npm run account:reset -- --username admin`，按提示输入并确认新密码。输入不回显，重置后该账号的现有登录会话失效。登录时勾选「记住此设备」，本次会话的有效期为 30 天，未勾选时为 12 小时。

在「我的 → 登录与安全」登记通行密钥、关联已配置的 [单点登录提供者](docs/sso.md)，或修改密码。登记和关联要验证当前密码。以后可在登录页使用设备支持的指纹、面容或屏幕锁，也可继续用密码。修改密码后，账号的其他会话失效。总览显示运行 CordisS 的主机 CPU、内存、数据卷及运行时间。

设置从桌面图标栏底部或手机底部进入。左侧「偏好」列表区分外观和工作区。主题、语言及列表偏好保存在当前浏览器。状态数据在后台重新验证，界面在请求期间保留已有内容。独立窗体打开的 PWA 提供内置历史导航。

「工作区」可选择桌面列表密度。紧凑模式缩小共享表格的上下留白，触屏布局仍使用适合点按的尺寸。

「文件」的「主目录」显示当前账号在 CordisS 中上传或创建的文件和目录。首次打开时建立「图库」「音乐」「文档」「视频」「下载」，有同名条目时沿用已有内容。通过页头的路径返回任意父级。右键点击空白区域可新建、上传、调整视图和排序。右键文件或文件夹可使用当前条目支持的操作。账户存储用量也包含插件为该账号保存的数据。

通过宿主配置的 `hostFiles` 可以在左侧「位置」加入磁盘上的真实目录。每项需声明 `id`、显示用的 `label`、绝对路径 `root` 和授权的 CordisS 账户 ID 列表 `subjects`。可选的 `operations` 为来源开启下载、新建目录、上传、重命名、移动或删除，对应值为 `download`、`createDirectory`、`upload`、`rename`、`move`、`delete`。操作仍受 CordisS 账户授权和服务进程的系统权限约束。省略 `operations` 时提供目录浏览和当前目录的名称搜索。启用来源需要系统的 C 编译工具。

个人文件可从条目菜单移入「回收站」，多选时可批量移入或恢复。恢复优先使用原目录，原目录不存在时恢复到主目录。单项有同名条目时可更名后恢复。批量恢复有冲突时整批取消。回收站内容仍占个人存储配额，确认彻底删除后才释放。

## 文件相关插件

- 「文件 → 媒体库」按类型浏览个人文件中的图片、音频和视频，不复制源文件。兼容的音视频可直接播放和定位；续播进度按账号保存在当前浏览器。
- 「备份」将所选个人文件夹打包为可下载的 `.tar.gz`。还原前可浏览和搜索归档内的目录。可以把选中的备份校验并还原到新目录。原目录和同名文件会保留。打包和还原都通过任务中心跟踪，并计入个人存储配额。
- 「下载」将公网 HTTP 或 HTTPS 直链保存到个人文件夹，下载记录按账号隔离，可搜索文件名并跟踪任务。可填写 SHA-256，摘要一致时才保存。默认不需要预先配置来源；管理员仍可用 `downloadOrigins` 限定允许的来源。每次连接和重定向都会验证目标地址，拒绝内网及特殊地址；目前要求服务提供文件大小，并有单文件大小上限。
- 「文件 → 位置」并列展示已授权的本机位置、WebDAV 和 Google Drive。具有管理权限的用户可在该分组添加、编辑和移除位置；新位置默认只对创建者可见，凭据加密保存，移除不会删除远程文件。WebDAV 密码留空会保留已有凭据，HTTP 连接会明文传输凭据，优先使用 HTTPS。Google Drive 的接入、多账号及个人文件夹定时备份见[云盘位置与定时备份](docs/cloud-locations-and-backups.md)和[云盘接入 Skill](.agents/skills/cordiss-cloud-storage/SKILL.md)。原有 `externalStorage` 配置继续有效。

## CLI 与 MCP

```sh
npx --no-install cordiss status
npx --no-install cordiss actions list
```

动作命令使用 API Key。可在「我的 → API Key」中创建 Key，也可轮换和撤销。动作发现需要 `actions:discover`。从安全的调用环境提供 `CORDISS_API_KEY`，或用 `--api-key-stdin`。MCP 的 stdio 入口为 `node packages/ai-client/bin/mcp.mjs`。CLI、MCP 和网页会话分别通过同一宿主授权与相应凭据范围访问动作。参见 [AI 动作协议](docs/protocols/ai-v1.md)。

`npx --no-install cordiss model-gateway help` 离线输出模型网关的结构化接入说明，不读取密钥或连接服务。模型网关使用独立的模型服务访问密钥，不使用上述动作 API Key。模型服务网关的使用与接口边界见[模型网关 Skill](.agents/skills/cordiss-model-gateway/SKILL.md)和[插件说明](plugins/model-services/README.md)。

需要运行旧的问候示例时，以 `EXAMPLE_MESSAGE='Hello from Cordis' npm start` 启用服务端示例，然后运行 `npx --no-install cordiss hello`。调用 `example.hello` 动作还需要 `example:read` 权限。

## 插件与开发

先读 [插件开发 Skill](.agents/skills/platform-plugin-development/SKILL.md) 和 [插件 SDK](packages/plugin-sdk/INTEGRATION.md)。后端插件可注册作用域路由、能力及动作；浏览器插件可声明受控页面、菜单、设置面板、可复用组件和语言词条。公用表格、表单、文件选择、确认框与任务进度归共享 UI 层，插件只声明业务字段和动作。

可通过 `CORDISS_SERVER_CONFIG` 指向宿主 JSON 配置。它支持 `port`、`bindHost`、`origin`、`dataDirectory`、`quotas`、`device`、`pluginHmr`、`plugins`、`pluginStore`、`oidcProviders`、`hostFiles` 和可选的 `proxyDnsSocket`。每个本机插件条目包含 `directory`、`trusted: true` 与可选的 `permissions`、`scopes` 和 `config`。配置审阅过的插件目录后重启，宿主读取清单，分配能力范围并加载构建产物。静态浏览器插件资产不应包含秘密或私人数据。

具有 `plugins:develop` 权限的登录用户可打开「设置 → 插件管理」。在「插件商店」安装宿主配置的本地可信包，在「已安装插件」对由商店安装的插件进行启停。宿主保存启停状态，内置和配置启动的插件也会显示在已安装列表。默认商店提供随应用构建的 SDK 示例，也可在配置中用 `pluginStore` 替换。条目使用与 `plugins` 相同的可信目录及授权声明。

默认商店还提供以下独立插件。安装后在插件详情保存配置。停用时卸载其浏览器贡献及服务端接口。

- 「影音订阅」支持多个个人或共享来源，可接入哔哩哔哩、Audius、网络电台、PeerTube、RSS / Atom、Emby 和 Jellyfin，在同一页面搜索与播放。具体来源能力和限制、旧订阅兼容及插件扩展方式见[影音来源说明](plugins/media-subscriptions/README.md)。
- 「模型服务」可在插件设置中启用宿主本机服务，选择 Ollama 或 OpenAI 兼容接口及端口。家中其他受信任地址由管理员放在商店条目的 `config.services`，每项包含 `id`、`label`、`provider`、`url`，可选 `subjects` 和 `tokenEnv`。
- 「代理服务」可在插件设置中启用本机只读 Clash / Mihomo 控制器，默认端口 `9090`。本机令牌从 `CORDISS_MIHOMO_SECRET` 读取。商店条目的 `config.services` 可指定其他受信任控制器和有权访问的账户。切换节点需要选择明确允许管理的控制器并确认。

- 「服务健康」检查受信任服务的 HTTP 状态、响应时间和上次检查。插件设置可启用本机服务并选择端口和路径。其他服务可由管理员加入商店条目的 `config.services`，每项包含 `id`、`label`、`url`，可选 `subjects` 与 `tokenEnv`。页面在前台定时刷新，也可以手动检查或筛选异常。
- 「文件校验」在浏览器内分块计算 SHA-256，可选择或拖入一批文件，比对发布方提供的摘要、复制结果或取消正在进行的计算。

任务详情可以复制链接，打开链接时仍需要通过任务所属账号的权限检查。

`pluginHmr: true` 开启插件开发热更新。用具有 `plugins:develop` 的本机浏览器会话登录即可连接开发更新。宿主使用已声明构建文件的内容指纹替换插件，失败时恢复上一版。壳、导航与宿主状态保留，插件组件会随新生命周期重新挂载。完整开发接线与示例见 [插件 HMR](packages/plugin-sdk/DEV-HMR.md)。

开发监听工具会按插件的 `build` 脚本重新构建，并原子发布完整版本。先运行以下命令，再将输出指针路径填入宿主配置的 `plugins[].directory`。

```sh
npm run plugin:watch -- --source packages/plugin-sdk/example --pointer /tmp/cordiss-example/current
```

## 安装 PWA 与设备边界

本机可从浏览器菜单安装，支持安装提示的浏览器也可使用工具栏图标。在手机上打开手机可访问的 HTTPS 地址后，从浏览器的安装入口添加应用。Service Worker 缓存应用壳，平台 API 使用实时数据。离线时仍可调整本地设置。

小米适配器和 Docker 工作在受信任宿主显式配置的驱动上。Docker 写操作有授权、任务状态、镜像许可、厂商容器保护及宿主容量检查。发往 Engine 的操作如果结果不确定，应用会回读状态。真实 NAS 和设备空间须按 [设备插件](plugins/device/DOCKER-POLICY.md) 与 [验收清单](docs/verification.md) 进行独立验收。

私密空间在可信浏览器中解锁，服务端持有密文。外层与可选内层分别使用自己的密码和恢复码。解锁后可在工具栏选择闲置自动锁定的时长。详见 [私密空间的协议和保密边界](plugins/private-vault/README.md)。

## 本机验证

```sh
npm test -- --module proxy                  # P0 与代理模块相关的 P1
npm test -- --changed plugins/device/src/actions.js
npm run test:browser -- --module storage    # 按需检查文件页面
npm run test:p2 -- --module proxy           # 按需扩大到代理模块非浏览器 P2
npm run test:catalog                       # 查看文件分级
```

默认按 Git 变更选择 P0 和相关 P1；没有 Git 信息时只运行 P0 并提示手动指定范围。仅在用户明确要求全量回归时运行 `npm run test:full`。浏览器测试使用本机 Chrome、临时数据和已构建的页面；用 `CORDISS_TEST_WEB_ROOT` 指向本次独立构建，避免使用过期的 `dist`。完整规则和其他命令见 [测试分级与选择](docs/test-priorities.md)，宿主及插件的行为验收见 [架构与集成契约](docs/architecture.md) 与 [验收矩阵](docs/verification.md)。
