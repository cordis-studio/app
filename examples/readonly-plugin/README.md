# 独立插件示例

`@personal-platform/library-demo-plugin` 是一个只包含 ESM 导出的独立包。宿主以 `library-demo` 为 ID 加载后，插件公开 `library-demo.count`，用于统计合成书架记录。它通过 Standard Schema 检查配置，通过动作 Schema 约束输入与输出。默认虚构数据是小说 2 本、参考书 1 本。

在 CordisS 仓库根目录通过安装后的包走一次完整验证。

```sh
npm ci --ignore-scripts
node --test test/standalone-plugin.test.js
```

测试在临时目录创建并安装 npm tarball，将该包的导出挂载到本机宿主，再通过 HTTP 验证配置、权限、参数和卸载。测试使用合成身份和 Key，只监听回环地址。

集成到自己运行的宿主时，从安装后的包导入默认导出，并通过 `host.mountPlugin('library-demo', plugin, { fiction: 7 })` 加载。宿主负责为调用者签发带 `library-demo:read` scope 的 Key，发现动作还需要 `actions:discover`。以下请求体提交到 `POST /v1/actions/library-demo.count`。

```json
{"input":{"shelf":"fiction"}}
```

配置 `{ "fiction": 7 }` 时返回 `{"result":{"count":7}}`。空输入对象计算所有书架。调用 `/v1/actions` 的认证和响应约定见 [AI 动作协议 v1](../../docs/protocols/ai-v1.md)。
