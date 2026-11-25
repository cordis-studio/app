# CordisS 插件 SDK 1.0.0

目标环境为 Node.js 22.12+（22.x）、Cordis 4.0.0-rc.13、React 与 React DOM 19.3.1、Vite 8.3.8。包名 `@cordiss/plugin-sdk` 是此本地原型内的导入契约，版本 1.0.0 采用精确匹配。前端与后端各自持有 Cordis Context。

## 模块与依赖方向

| 目录 | 责任与入口 |
| --- | --- |
| `sdk/` | 清单、版本及公共浏览器定义。Node 的 `local-package.mjs` 仅预检包文件。 |
| `server/definition.mjs` | `@cordiss/plugin-sdk/server`。无宿主依赖，小型定义函数可直接进入后端发行物。 |
| `server/runtime.mjs` | `@cordiss/plugin-sdk/host/server`。将定义适配到宿主 Cordis fiber 和宿主注册服务。 |
| `browser/registry.mjs` | `@cordiss/plugin-sdk/host/browser`。宿主浏览器注册表，使用 Cordis 管理贡献。 |
| `shared/` | React/DOM/JSX 导出、公共 UI 类型与共享组件实现。UI 通过宿主自己的基础控件实现。 |
| `host/` | Vite 接线、React 投影、浏览器加载器、本地安装与资产处理。宿主处理身份、授权、会话和 HTTP。 |
| `example/`、`test/` | 独立打包示例、合成数据和隔离验收。 |

安装包根目录包含 `cordiss.plugin.json`。清单示例见 `example/cordiss.plugin.json`。插件可分别提供 backend、browser 和浏览器样式/资源。后端 Config 可用 Standard Schema v1 校验。后端服务通过 `requires/provides` 声明精确版本，浏览器可复用组件独立声明版本。固定字段和文件列表可用 `validateManifest` 检查，TypeScript 类型随 SDK 导出。

## 后端接线

宿主持有 HTTP、Cordis、鉴权和动作服务。其 `mountPlugin(id, component, config)` 为插件创建带身份的 fiber，并作用域化 `platformRoutes.register(path, options, handler)`。对内置和外部插件都可调用：

```js
const stop = await mountServerPlugin(host, manifest, definition, { config, grants })
await stop()
```

开发者在 `setup(ctx, config)` 里使用 `ctx.route`、`ctx.effect`、`ctx.provide`、`ctx.service`。受保护路由的权限必须同时在清单和宿主 grant 中；宿主从每次请求得到可信 principal，交给 `(request, { principal, params, input, reauthorize })` 处理器。需要长期请求或二次授权的动作使用请求绑定的 `reauthorize`。注册发生在 setup；应以 `effect` 或返回 disposer 管理定时器、事件、任务等资源。精确版本的依赖服务消失时 Cordis 暂停消费者，服务恢复后重新建立其生命周期。

动作插件声明 `actions: true`，使用 `ctx.platformActions.register(name, metadata, handler)`。ID 由宿主分配为 `<plugin-id>.<name>`。处理器接收已认证的 `{ input, principal }`。只在动作可以安全进入 AI 发现/调用接口时显式设置 `exposeToAi: true`。省略该标志时 SDK 默认传 false。验证时动作宿主允许同源会话调用未开放动作，API Key 发现和调用均过滤未开放动作。动作路由发现、参数及结果校验、用户或服务身份以及 API Key scope 由宿主校验。

### 请求来源和传输策略

路由处理器 context 和动作处理器 call 都包含只读 `trustedOrigin` 与 `trustedTransport`。前者是宿主按真实入口及严格 Host 校验绑定的规范 origin，无法确认时为 `null`；后者为 `https`、`http`、`loopback-development` 或 `null`。不能从 Origin、Host 或转发头自行推断可信传输。插件请求视图不暴露认证头、转发头或内部客户端地址头；`remoteAddress` 由宿主验证绑定，`headersDistinct.origin` 有值时为只读单值数组。

对可能接收密钥或其他要求 HTTPS 的路由或动作，在注册选项显式声明 `requireHttps: true`。宿主在解析 JSON、取得插件 bearer 和执行处理器前强制检查此策略；动作验证入口同样检查。处理器仍应依据 `trustedTransport` 二次复核。服务端提前拒绝不能撤回客户端已经在网络上传出的数据。

`allowLoopbackHttp: true` 只可与 `requireHttps: true` 一起显式声明，默认关闭。只有宿主另行启用 `allowLoopbackSecureContext: true`，且真实 TCP 监听及对端、来源均为回环时才可能产生 `loopback-development`。Unix socket 和非回环 listener 不可启用该例外。本机其他能连接开发端口的进程及其转发者均处于此开发信任边界；生产环境不使用该例外。没有声明的既有 API Key 动作继续按原授权策略运行。

### 插件管理配置

可以在插件清单用 `configSchema` 声明管理员可编辑的 JSON Schema。管理页复用 `SchemaForm` 渲染字段，宿主在保存时再用 JSON Schema 2020-12 校验。配置根结构是 `type: "object"`，需要声明 `properties` 和 `additionalProperties: false`。支持字符串、布尔值、数字、整数、枚举和枚举多选。`title` 和 `description` 提供字段名称和介绍。初次安装从各字段的 `default` 初始化，因此必填字段同时需要声明默认值。示例可参见 `example/cordiss.plugin.json` 的问候语字段。

`configSchema` 及其默认值属于公开包的元数据。凭据由宿主独立提供，存放在未声明为可编辑的配置字段中。插件 `setup(ctx, config)` 收到由宿主配置和可编辑字段组成的配置对象。启用的插件保存后用新配置重新激活，激活失败时恢复原配置。停用的插件在重新启用时使用已保存的配置。

## 浏览器接线

在现有 `web/vite.config.js` 中保留 Tailwind 插件并追加 `sharedPluginRuntime({ hostUi: 绝对的宿主UI模块路径 })`。入口 HTML 由此插件生成 import map。生产映射使用带内容指纹的同一宿主模块图，开发映射复用 Vite 缓存的 React 模块。由宿主 UI 桥接模块复用当前 shadcn 基础实现：

```js
import { createSharedUi } from '@cordiss/plugin-sdk/host/ui'
import '@cordiss/plugin-sdk/host/ui.css'
import { Button } from './components/ui/button.jsx'
import { Dialog, DialogPanel, DialogTrigger } from './components/ui/dialog.jsx'

export { Button, Dialog, DialogPanel, DialogTrigger }
export { DialogClose, DialogContent, DialogTitle } from './components/ui/dialog.jsx'
export { Popover, PopoverTrigger, PopoverContent } from './components/ui/popover.jsx'
export const { ResourceTable, SchemaForm, TaskProgress, StoragePicker, StatusMessage, ConfirmAction } =
  createSharedUi({ Button, Dialog, DialogPanel, DialogTrigger })
```

宿主入口加载桥接模块或引入共享 CSS，以便首屏包含样式。继续使用已有主题语义变量。插件只从 `@cordiss/plugin-sdk/react`、`@cordiss/plugin-sdk/ui` 和 `@cordiss/plugin-sdk/browser` 等公共入口导入，JSX 编译使用公共 `jsxImportSource`。项目内 Vite 配置可直接复用 `cordissBrowserBuild`。该配置拒绝私有 React、React DOM、Cordis、Radix 或 shadcn 入口，并检查生成图及外部 imports。插件需提交 CSS 资源或打包内联资源，生命周期注册在 `apply` 或 `platformBrowser.onDispose` 中处理。

浏览器宿主启动后 `await createBrowserRegistry({ context, hostScopes, hostContainers, reservedPaths })`。可以传已有浏览器 Cordis Context。把 `usePluginNavigation(registry, mayAccess)` 的菜单投影映射到现有壳导航。将 `PluginRouteOutlet` 放入壳的工作区，使用由现有壳路由解出的 pathname。使用 React Router 的宿主可传 `useLocation().pathname`，设置页继续原有导航并在指定位置挂 `PluginPanels`。如果保留旧壳的 hash 历史，只有当前 registry 中的注册路径可进入插件工作区，hash 应在壳边界转换成该 pathname。路径在重新注册后的 scope 上重算。卸载当前页面时 `fallback('not-found')` 可回退到现有导航；未授权路径为 `fallback('forbidden')`。两者文案由宿主决定。宿主持有现有图标栏、主题、响应式布局、安装设置及会话状态。

路由和容器只接受规范化的静态路径。默认插件根为 `/app/plugins/<id>`；一个注册只有父容器或显式委托才可嵌到已有子树。远程/外部贡献需要所有者 allow、清单 routeScopes 和宿主 grants。要允许贡献者再建子 scope，所有者也声明 delegate。对外部 scope 的根路径只授权后代；容器嵌套继承 scope 和父容器全部权限。停用上游后下游从投影立即撤销，重新提供 scope 后由宿主按依赖顺序重新挂载消费者。宿主与插件都可以按组件 ID 和精确版本查询，插件消费外部组件还需要提供者 allow 和授权。订阅 registry 版本可观察停用变化。网页投影在每次渲染传当前 `mayAccess(permission)`，实际数据和动作仍由后端鉴权。

### 一级入口与模块列表

`platformBrowser.menu({ id, route, label, icon })` 登记一级入口。宿主将这类入口显示在图标栏或手机的底部导航。插件自己的子页面可以通过 `parent` 指定同一插件已经登记的一级菜单 ID。

```js
browser.menu({ id: 'reports', route: 'home', label: 'Reports' })
browser.menu({ id: 'history', route: 'history', label: 'History', parent: 'reports' })
```

子菜单指向插件自己登记的独立路由。宿主通过投影的 `parentHref` 将它放到当前模块的二级列表。该投影需要同时满足父菜单和子路由的权限；父菜单或子路由撤销时，子菜单随之撤销。一级菜单投影保留原有形状，子菜单保持同样的语言解析。每个子菜单路由只登记一次，子菜单只能挂在一级菜单下。

子菜单可用 `group: { key, fallback }` 声明本地化分组，同一父菜单内至多一个子菜单可声明 `isDefault: true`。宿主从模块根地址进入时，会替换为当前用户可访问的默认子页面，使选中项、标题和内容一致；未声明或无权访问默认项时保留根页面。不要依靠菜单顺序或额外重定向模拟默认行为。交互标准见 [工作区导航与看板交互](../../docs/ui-patterns.md)。

## 浏览器语言

宿主用 `@cordiss/plugin-sdk/i18n` 的 `createLocaleStore()` 建立一个 store，并传给 `createBrowserRegistry({ localeStore })`。内置浏览器运行时也接收该 store。配置支持 `storage`、`preferredLocales` 和 `fallbackLocale`。初始语言依次采用有效的已保存选择、显式初始值、首个受支持的浏览器语言和默认语言。中文与英语的语言标签分别归一化为 `zh-CN` 和 `en`，默认语言为 `zh-CN`。调用 `setLocale()` 后，同一页面里的宿主和插件订阅随即更新。存储不可用时，本次页面会话仍可以切换。

插件定义在 `messages` 中声明自己的词条，`inject` 声明 `platformI18n`。在 `apply(ctx)` 里取得 `ctx.platformI18n.scope()`，再由组件调用 `useBrowserI18n(scope)`。完整用例见 [独立示例](example/browser.jsx)。也可以把 `scope.subscribe` 和 `scope.getSnapshot` 直接交给 React 的 `useSyncExternalStore`。停用时 Cordis 释放作用域及其语言订阅。

列表页的搜索、筛选和新建操作可使用 `@cordiss/plugin-sdk/ui` 的 `PageToolbar`：页面负责状态、权限和动作，宿主负责将工具栏放到当前工作区的顶部。页头搜索使用 `ToolbarSearch` 或结构化 `search` 项，以文件页相同的图标和弹出搜索框呈现；筛选与图标按钮保持紧凑且垂直对齐。窄屏由宿主处理排列，触控目标至少 44 px。组件脱离工作区时原位呈现，路由卸载时一并移除；不应在 DOM 中手动查找或修改宿主 header。

优先使用 `items` 结构声明 `breadcrumbs`、`search`、`select`、`action` 控件；宿主负责布局、图标和无障碍名称。面包屑可直接使用共享 `Breadcrumbs` 的条目数组。复杂操作仍可通过 children 组合共享控件；面向旧宿主的插件可通过 `PageToolbar.supportsStructuredItems` 检测并提供回退。

需要在当前插件页展示二级详情时，使用 `ui.useWorkspaceBreadcrumbs` 声明相对于当前页的层级和返回动作。宿主负责将返回按钮和层级放在同一面包屑导航中；列表收起时，展开按钮位于面包屑左侧。不要把详情返回按钮当作普通 `PageToolbar` 操作放在标题之后。列表页传空数组，离开详情或路由时会自动清理；hook 必须在组件中无条件调用。旧宿主或脱离工作区运行时，返回值为 `false`，页面应提供自己的回退入口。

面包屑条目可通过 `icon` 提供对象图标；图标包含状态角标时，用 `ariaLabel` 提供包含对象名称和状态的完整可访问名称，并在状态变化时更新，避免仅靠颜色表达状态。
当根面包屑和返回按钮需要不同目标时，用 `root: { href, onActivate }` 单独声明根项；未指定时沿用 `back` 的目标。

```jsx
const useBreadcrumbs = ui.useWorkspaceBreadcrumbs ?? (() => false)
const hosted = useBreadcrumbs(item ? [{ label: item.name }] : [], {
  back: item ? { label: '返回列表', onActivate: closeDetail } : undefined,
})
```

```jsx
<PageToolbar className="reports-toolbar">
  <ToolbarSearch label={searchLabel} value={query} onChange={setQuery} />
  <Button size="icon" aria-label={addLabel} onClick={add}><Plus aria-hidden="true" /></Button>
</PageToolbar>
```

独立于页面搜索栏的全局操作可使用 `<PageToolbar align="end">`，宿主会将其放到标题栏最右侧；窄屏仍保持在标题栏，脱离工作区时原位呈现。多个工具栏随路由卸载，插件不得直接修改宿主 DOM。

- `t(key, values?, fallback?)` 依次读取当前语言、宿主默认语言、后备文案和键名。把 `{name}` 形式的占位符与自有的字符串、数字、布尔值或 bigint 变量配对，缺失变量保留占位符。返回值按纯文本渲染。
- `formatNumber(value, options?)`、`formatDateTime(value, options?)` 和 `formatRelativeTime(value, unit, options?)` 使用同一语言和原生 Intl 选项。
- `platformBrowser.menu()` 和 `platformBrowser.panel()` 的 `label` 支持 `{ key, fallback }`，由宿主在登记项自己的词条域内解析。原有字符串标签仍然可用。标签本地化由运行期贡献声明，安装清单保留原有字段。
- 主页看板使用 `platformBrowser.panel({ id, container: 'host:dashboard', scope: 'dashboard.widgets', label, component, permissions })` 注册。插件需在清单声明 `routeScopes: ['dashboard.widgets']`，并由宿主授予该 scope 和所需权限。宿主负责卡片的位置、尺寸和隐藏，贡献随插件卸载或权限撤销自动移除；组件应处理加载、错误和空状态。
- 看板可声明 `defaultSize: { w, h }` 作为首次添加时的网格建议，宽高均为 2–12 的整数。该值只影响没有已保存布局的新卡片，用户自行调整的尺寸优先。组件自身已有可见标题时可声明 `hasHeading: true`，避免编辑工具栏重复显示标题。

- 看板组件接收 `{ viewport }`：`width`、`height` 是宿主内容区的实际 CSS 像素，首次测量前可能为 0；`mode` 为 `desktop`、`tablet` 或 `mobile`；`grid` 含 `x`、`y`、`w`、`h` 和 `columns`，均为网格单位、坐标从 0 开始。拖拽、调整大小、视口改变或添加侧栏出现时数值会更新。组件应依据像素尺寸选择紧凑或详细展示，允许内容滚动，不能依赖固定断点或将大小作为身份、权限或数据访问凭证。权限仍由宿主投影与后端鉴权共同决定。已有不声明 props 的插件可继续使用；新插件可从 `@cordiss/plugin-sdk/browser` 导入 `DashboardPanelProps` 和 `DashboardPanelDefinition` 类型。三种布局按账号保存在服务端并可跨设备使用；修改需要 `dashboard:manage`，插件暂时不可用时保留它的布局。

```jsx
function Summary({ viewport }) {
  return viewport.width >= 400 && viewport.height >= 240
    ? <DetailedSummary /> : <CompactSummary />
}
ctx.platformBrowser.panel({
  id: 'summary', container: 'host:dashboard', scope: 'dashboard.widgets',
  label: { key: 'summary', fallback: 'Summary' }, component: Summary, permissions: ['reports:read'],
})
```
- 文件条目与路径栏使用 `platformBrowser.panel({ id, container, scope: 'files.actions', label, icon, component, permissions })` 注册，`container` 分别为 `host:file-actions` 与 `host:path-actions`。清单须声明 `routeScopes: ['files.actions']`，并声明 `storage:access` 和操作额外所需权限；安装时必须得到对应宿主授权。此作用域不授予路由或子作用域；菜单容器要求 React 图标。请为 `label` 提供中英文词条。
- 从 `@cordiss/plugin-sdk/browser` 导入 `FileMenuActionProps` 或 `FileMenuActionDefinition`。选中后，宿主在菜单外挂载组件，传入 `{ context, onClose, onComplete }`：`context.target` 是 `entry` 或 `path`，`entry` 是选中的条目描述（路径栏为 `null`），`locationId: null` 表示个人文件位置，`parentId` 是当前目录的 ID（根目录为 `null`），`path` 是位置内的路径，`principalId` 是当前账号。元数据仅作上下文提示，不是权限凭证或并发版本；读写走原有服务端授权 API，不适用的位置或条目应明确说明。`onClose` 关闭面板，`onComplete` 关闭并刷新列表。账号切换、权限变化导致投影不可用或贡献卸载时，宿主卸载面板；组件应取消在途工作并清理敏感状态。
- 远程位置目前投影路径栏贡献，`locationKind` 为 `webdav` 或 `google-drive`。Google Drive 的 `parentId` 和 `path` 使用服务端返回的稳定路径段，其中包含文件标识，不是显示名称；插件应将这些值视为不透明上下文并继续由服务端校验授权。

## 需要身份复核的动作

1. 在插件清单的 `permissions` 声明 `identity:verify`，在宿主安装配置中明确授予。继续声明此动作本身需要的业务权限。
2. 在 `ctx.platformActions.register()` 的动作元数据加 `verification: true`。处理器仍使用原有的输入 Schema、当前身份和授权复核。宿主只通过当前浏览器会话执行该动作。此类动作保持 `exposeToAi: false`。
3. 在浏览器插件的 `apply(ctx)` 中调用 `const reference = ctx.platformBrowser.verifiedAction('action-name')`。组件中调用 `const run = useVerifiedAction(reference)`，用户触发时用 `await run?.(input)`。取消或验证失败返回 `undefined`，完成时返回动作结果。宿主负责确认弹窗、系统验证和一次性提交。

参考 [可安装的 SDK 示例](example/browser.jsx) 和 [后端注册](example/backend.mjs)。插件自己的业务授权和资源所有权检查仍在动作处理器中执行。

## 高阶组件

完整受控 props 见 `shared/ui.d.mts`。同一个宿主页面壳可映射业务插件的 sections 声明：

- `ResourceTable` 接 stable rowKey、列渲染函数、当前行、筛选值与分页回调。表头、空状态和分页标签由声明提供。页码从 1 开始。
- `SchemaForm` 支持一个对象层级的字符串、数值、整数、布尔和基元枚举，显示 required 与基础范围限制。主壳接线到统一动作客户端并负责 pending/error，服务端执行完整 Schema 校验。
- `TaskProgress` 根据 completed/total 显示已知或不定进度。任务查询、轮询和授权归宿主。
- `StoragePicker` 只接不透明 ID、名称和类型。选中或打开时回调 ID。宿主负责取得下一层与做资源授权。
- `ConfirmAction` 提供模态确认。`onConfirm` 可返回 false 保持打开，业务失败由主壳处理并传递 error。`StatusMessage` 显示共享反馈。

### 对话框与表单抽屉

打开表单、设置详情或提交确认时，使用 `Dialog` 配合 `DialogPanel`。标题、可选图标、关闭按钮和可选说明在顶部，内容区独立滚动，操作按钮留在底部。标题、关闭标签和操作文字由调用方提供。菜单和导航底部抽屉沿用它们各自的交互组件。

`DialogPanel` 默认在宽屏和窄屏居中。桌面右侧抽屉用 `side="right"`，手机全屏用 `mobile="fullscreen"`。遮罩默认可点击关闭。需要用户明确退出时可设 `closeOnBackdrop={false}`。请求提交期间可用 `closeDisabled={pending}` 同时禁用关闭按钮、遮罩和 Escape。受控对话框的 `onOpenChange` 负责更新打开状态。`DialogTrigger` 会在对话框关闭时恢复焦点。无触发器时可用 `onCloseAutoFocus` 恢复到发起操作的元素。

按钮需要常驻底部时，传入 `footer`，用 HTML `form` 属性把提交按钮与主体内的表单关联。`SchemaForm` 支持通过 `id` 设置表单标识、通过 `hideDefaultActions` 使用底部按钮。

```jsx
import { useId } from '@cordiss/plugin-sdk/react'
import { Button, Dialog, DialogClose, DialogPanel, DialogTrigger, SchemaForm } from '@cordiss/plugin-sdk/ui'

function Editor({ title, closeLabel, cancelLabel, saveLabel, schema, value, onChange, onSubmit, pending }) {
  const formId = useId()
  return (
    <Dialog>
      <DialogTrigger asChild><Button>{title}</Button></DialogTrigger>
      <DialogPanel
        title={title}
        closeLabel={closeLabel}
        side="right"
        mobile="fullscreen"
        closeDisabled={pending}
        footer={<>
          <DialogClose asChild><Button type="button" variant="outline" disabled={pending}>{cancelLabel}</Button></DialogClose>
          <Button type="submit" form={formId} disabled={pending}>{saveLabel}</Button>
        </>}
      >
        <SchemaForm id={formId} schema={schema} value={value} onChange={onChange}
          onSubmit={onSubmit} pending={pending} hideDefaultActions />
      </DialogPanel>
    </Dialog>
  )
}
```

## 本地可信安装

`createLocalPluginCatalog` 由宿主组合层调用。先在宿主显式安装配置中登记用户审阅过的解包目录，再以 `catalog.install(root, { trusted: true, permissions, scopes, config })` 准入。安装前确认清单、路径、文件和宿主 grants。目录内符号链接会被预检拒绝。浏览器资产按文件白名单读取为固定快照；后端只复制已声明的单文件 ESM 到私有暂存目录，由宿主导入并调用后端 SDK。后端包应把自身业务依赖编入单文件，无需在暂存目录寻找宿主实现。示例打包用 `npm pack`，宿主管理员解包已审阅的本地文件。

```js
const catalog = createLocalPluginCatalog({
  async mountBackend({ manifest, modulePath, grants, config }) {
    const { default: definition } = await import(pathToFileURL(modulePath).href)
    return mountServerPlugin(host, manifest, definition, { grants: grants.permissions, config })
  },
})
await catalog.install(unpackedPluginDirectory, { trusted: true, permissions, scopes, config })
```

在现有宿主静态分发层为 `await catalog.handle(request, response, pathname)` 加一个已知处理器，它只供给 `/_cordiss/plugins` 目录和已声明的浏览器文件。可把处理器作为组合层参数传给 `createHost`，继续让 `/v1` 路由和现有 `createWebHandler` 按当前优先级工作。插件 CSS 可用相对 URL 引用同一包内的 assets。此浏览器发行物将暴露给页面客户端，严禁携带凭据或私有数据。现有 Service Worker 的精确壳资源白名单不需要加入动态 plugin 路径。

前端 `fetchLocalPlugins()` 取得宿主确认的描述符，`createBrowserPluginLoader({ registry }).mount(record)` 同源加载模块和样式，失败会回收注册和链接。初始应由壳先用原有载入/错误状态，再按所有者优先顺序挂载。停用时执行 `loader.unmount(id)` 和 `catalog.uninstall(id)`，关闭时分别执行 dispose。目录变化由宿主触发页面端更新或重新获取。未引入自动启动数据库或迁移，宿主重启时按获准配置重新安装；业务持久数据沿用宿主存储，停用后继续保留。安装失败撤回已暂存资源，且可修复后重试。

此模式运行受信任的同进程后端代码和同源浏览器代码。权限声明、模块图检查、内容指纹和路径白名单保护 SDK 与安装的接口。进程隔离需要单独的运行环境。JavaScript 原生模块可能留在运行时缓存中，停用撤销 SDK 贡献、宿主管理的资源和样式，已加载的模块字节可以继续驻留内存。

## 验收命令

```sh
npm ci
npm run typecheck
npm test
npm run build
npm run test:browser
```

浏览器测试需要 Playwright Chromium，或设置 `CORDISS_TEST_CHROMIUM` 指向已安装的 Chromium/Chrome。测试将独立示例打包、解包到临时目录，从 loopback 安装目录中加载，在生产构建和 Vite dev 浏览器下执行。可设置 `CORDISS_TEST_HOST_MODULE` 与 `CORDISS_TEST_ACTION_HOST_MODULE` 指向主项目及动作宿主的 `src/host.js`，同时运行真实后端 HTTP 与权限行为测试。测试只用合成数据和临时目录。

### 可选的受限状态和 HTTP 响应能力

当前宿主可以在后端 `setup` 中提供 `ctx.pluginState`。它只访问当前插件 ID 的状态，插件应检查其存在性，以便在旧宿主上继续启用不依赖状态的功能。`read()` 返回当前 JSON 对象，初始状态为 `{}`；`update(draft => result)` 使用同步回调修改 draft，并在提交后返回 result。回调不可返回 Promise，抛错不提交。宿主对状态加密后以事务写入；并发更新互相串行，插件 ID 与密文认证绑定。状态大小上限为 8 MiB，停用或卸载插件不会自动删除状态。它不是用户资源存储，不能代替带用户授权的 `platformStorage`；插件须自行检查请求身份、资源权限并在副作用前 `reauthorize()`。

`ctx.respond` 也是可选的。它接受 `(status, body, headers)`，body 可为 JSON、`Uint8Array` 或 Node.js `Readable`；允许 `Content-Type`、`WWW-Authenticate`、`Retry-After` 以及用于流式媒体的 `Content-Length`、`Content-Range`、`Accept-Ranges` 响应头。后三项有严格格式校验；插件必须确认范围与响应正文一致。普通对象仍可直接返回。需转发客户端自定义 Bearer 的公共路由必须明确声明 `{ public: true, bearer: true }`，仅该路由的 `request.bearerToken` 会包含格式有效的单个 Bearer 值；重复或格式无效时为 `null`。此能力不会自动认证令牌，插件必须验证并限制它，且不能记录令牌。普通路由不暴露 Authorization。设置 `{ body: 'json', maxBodyBytes }` 可限制 JSON 大小，最大 4 MiB。处理器的 `signal` 随连接中断取消；流式处理还应通过 `effect` 在插件停用时取消操作。
# 站内消息

插件需在清单声明并获得 `notifications:send`，才能通过 `ctx.notifications.send({ userId, title, body, priority, deliverAt })` 向已有用户投递站内消息。`priority` 可为 `info`、`warning` 或 `critical`；`deliverAt` 是可选的 Unix 毫秒时间戳，默认立即投递。计划消息由宿主持久保存，不依赖浏览器页面保持打开。插件停用后旧能力句柄失效；已提交的计划消息保留。

插件不能选择发件邮箱、读取用户邮箱或 SMTP 凭据。紧急消息是否转发邮件由平台统一设置和用户偏好决定，发送失败或结果不确定时不自动重复投递。



对于必须兼容原生 `x-api-key` 客户端的公共路由，可额外显式声明 `apiKeyHeader: true`；此时唯一且格式有效的 `x-api-key` 会投影到 `request.bearerToken`，同时携带 Authorization 或重复凭据时拒绝。未声明的路由不会收到该头。插件仍须自行认证，不得记录凭据。


Gemini 原生客户端可按相同方式在公共 Bearer 路由显式声明 `googleApiKeyHeader: true`，将单个 `x-goog-api-key` 投影到 `request.bearerToken`。多种凭据头同时出现时拒绝。模型方法路由可使用参数名 `:modelMethod` 接收受限的 `模型名:generateContent`、`模型名:streamGenerateContent` 或 `模型名:countTokens`，其他动态参数保持原有字符限制。

## 宿主批准的凭证类型

通用插件在清单声明 `credentials:provider`，由宿主安装授权显式批准。后端在 `setup` 调用 `ctx.credentials.registerType('access', { label, personal: true })`，得到 `<plugin-id>.access`。标签可用字符串或 `zh-CN`、`en` 字典。`ctx.credentials` 是同步、按当前插件限定的 v1 视图。插件用 `issue` 为已获准的用户或服务身份和资源签发、用 `resolve` 查凭证及当前有效主体，再执行所属资源的授权。失败与不可用直接停止操作。保留签发方及其他插件的类型和凭证不可由当前插件注册或操作。

`registerPersonal(type, {actions,canIssue,issue,manage,usage})` 在插件激活期间可为本人凭证提供创建、管理和分页用量。管理回调接收 `{principal,credential,input}`，应从当前主体及本插件业务资源校验实际权限。宿主会校验会话、持有者和响应字段。普通类型的秘密只随签发或轮换返回一次。已有平台、模型和代理凭证使用对应保留类型。

经 `resolve` 确认识别后，HTTP 处理器可以向 `context.auditCredential(type, id, operation)` 登记一次调用，使用稳定的操作名。宿主在响应完成或中断后记录状态和耗时；业务消费账本继续由插件维护。相关命令、状态和迁移约定见 [统一凭证契约 v1](../../docs/unified-credentials-v1.md)。
