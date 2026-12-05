# CordisS 插件开发热更新

HMR 是宿主开发模式的可选能力。插件继续使用普通构建和 Cordis 初始化，所有被替换的资源都由原生命周期释放。已有宿主工作区、导航历史和 React 根实例贯穿更新。插件组件随新 fiber 重挂载，组件自身的临时状态会重置。

## 接入宿主

开发服务器绑定 loopback。只在宿主显式开启插件开发模式时创建随机的开发凭据，沿用宿主已有的开发配置通道将其提供给本机开发页面。开发凭据的作用域是这次运行的 HMR 控制接口。

```js
import { randomBytes } from 'node:crypto'
import { createDevPluginCoordinator } from '@cordiss/plugin-sdk/host/dev-server'

const devEnabled = localDevelopmentConfig.pluginHmr === true
const token = devEnabled ? randomBytes(32).toString('base64url') : undefined
const dev = createDevPluginCoordinator({
  catalog, enabled: devEnabled, token,
  onError: (error, pluginId) => reportDevelopmentError(pluginId, error),
})

for (const { dir, grants } of configuredLocalPlugins) {
  const options = { trusted: true, ...grants }
  if (devEnabled) await dev.watch(dir, options)
  else await catalog.install(dir, options)
}
```

宿主 web 静态分发依次调用 `dev.handle(req, res, pathname)`、`catalog.handle(req, res, pathname)` 和原有页面/静态资产处理器。已知 `/v1` 动作、身份和业务 API 保持宿主原有鉴权。开发接口使用 Authorization Bearer 和 loopback，地址栏与模块 URL 中均无开发凭据。应只把 token 交给已确认的本机开发来源，生产资源构建及业务凭据使用宿主原机制。

浏览器壳创建常规 loader 后，可在开发分支中启动一次连接：

```js
import { connectBrowserPluginHmr } from '@cordiss/plugin-sdk/host/dev-browser'

const pluginDev = connectBrowserPluginHmr({
  enabled: devEnabled, token, loader,
  hostScopes: ['settings.integrations'],
  onError: reportDevelopmentError,
})
```

开发连接的首个目录快照可以完成初次挂载；如果宿主已挂载插件，传入 `initial`（已挂载描述符）。把真实的宿主 scope ID 传给 `hostScopes`；同名插件的其他 scope 会按清单依赖先停消费者、再停提供者，并按反序挂载。替换期间若当前插件路由暂时消失，壳保留现有位置并展示当前的加载或缺失状态。宿主关闭时先执行 `pluginDev.dispose()`，再执行 `loader.dispose()`。服务端关闭先执行 `dev.dispose()`，然后执行 `catalog.dispose()` 和宿主的 HTTP/Cordis 关闭。若只停单个插件，使用 `const watched = await dev.watch(...)` 返回的 `watched.stop()`。

## 监听和版本

协调器监听清单及其声明的入口、样式和资源。手动构建、Vite 构建监听或统一开发脚本都可作为输入。监听器合并连续通知；文件暂缺或清单暂不可读时保留运行中的快照并重试。对于跨多个命令的前后端构建，建议先把同一代完整发行物输出到新目录，再从共享开发脚本原子发布：

```js
import { publishDevPluginBuild } from '@cordiss/plugin-sdk/host/dev-build'
await publishDevPluginBuild(completedPackageDirectory, watchedPackagePointer)
```

将 `watchedPackagePointer` 传给 `dev.watch`。指针位于本机开发目录，是由 SDK 原子替换的符号链接，构建脚本在新目录产出完整清单与文件。已有普通文件或目录会被保留并导致发布失败。同一次发布的浏览器和后端内容因此来自同一代，即使两个构建耗时不同。启动前先发布第一代。协调器只管理运行时快照，构建工具可以按其自身生命周期回收旧构建目录。

前后端清单与所有已声明文件共用一个内容指纹。开发协调器比较指纹，仅重载变化的插件和适用的浏览器依赖。后端使用新的私有 ESM 文件路径，浏览器使用带指纹的静态模块和 CSS URL。已加载模块的业务副作用仍应由普通 Cordis 作用域或 React effect 注册。

## 失败恢复

服务器保留上一成功版本的完整快照，并为旧浏览器资源保留短期访问。新版后端激活后，通过同源 SSE 发布候选；浏览器完成导入、样式加载及 Cordis 激活后回报带指纹的确认。候选版本在等待确认期间可能短暂服务开发请求。后端启动失败、浏览器加载或注册失败、确认超时都会触发上一版本恢复。此时同一个指纹的旧版本确认不会影响下一个候选。重新修好并发布不同内容即可继续热更新。更新成功后页面组件的普通运行时异常仍由宿主错误边界处理。

每个本机开发协调器一次只处理一个候选，并只接受一个开发 SSE 连接。开发标签页断开后连接可以重试。停用或关闭时会撤销插件作用域、释放临时快照并清除监听和重试任务。同进程可信执行、储存结构和业务迁移继续使用原宿主契约。

## 验证

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
npm run build
npm run test:browser
npm run test:hmr
```

HMR 端到端测试使用真实 Chromium 和 Vite 发行物，后端基于真实 Cordis。可设置 `CORDISS_TEST_HOST_MODULE` 以主宿主的实际 HTTP 端口运行；可设置 `CORDISS_TEST_CHROMIUM` 以现有 Chromium/Chrome 可执行文件运行。开发重载测试使用临时目录和合成状态。
