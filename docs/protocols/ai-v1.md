# CordisS 动作协议 v1

CordisS 用同一组 HTTP 动作服务网页、CLI 和 MCP。动作由已激活的 Cordis 插件注册，调用方获得的访问取决于当前身份、权限与插件策略。资源所有权在业务处理函数内检查。插件注册规则见[插件协议 v1](plugin-v1.md)。

## HTTP

| 方法和路径 | 鉴权 | 成功响应 |
| --- | --- | --- |
| `GET /v1/status` | 公开 | `{"status":"ok"}` |
| `GET /v1/plugins/example/hello` | 公开 | `{"message":"Hello from Cordis"}` |
| `GET /v1/actions` | Bearer API Key，含 `actions:discover` | `{"actions":[...]}`，按 ID 排序且仅包含当前 Key 有权限执行的 AI 动作 |
| `POST /v1/actions/{id}` | Bearer API Key 或同源浏览器会话，均需动作权限及策略通过 | `{"result":{...}}` |

API Key 通过 `Authorization: Bearer …` 传递。Key 的有效权限由身份提供者收窄为账号权限与 Key scope 的交集。Key 只能发现或调用显式开放给 AI 的动作。仅执行时可只授予动作权限，开启发现或使用 MCP 还需 `actions:discover`。浏览器会话只用于 POST，要求请求含单一 `Origin`，值与宿主配置的浏览器源相同。部署配置由宿主传给 `host.installActionRoutes({ browserOrigin })`。未配置浏览器源时会话调用返回 `403`。

动作 ID 由插件 ID 和动作名以点连接，例如 `example.hello`。每段最多 31 个小写字母、数字或分隔用连字符。发现响应中的每项包含以下字段。

| 字段 | 类型 |
| --- | --- |
| `id` | 动作 ID |
| `title`、`description` | 标题及用途说明 |
| `inputSchema`、`outputSchema` | JSON Schema Draft 2020-12。根类型为对象，引用在文档内部。 |
| `readOnly` | 布尔值。描述动作的副作用供调用端展示。 |

POST 使用 `Content-Type: application/json`，请求体为 `{"input":{}}` 或含业务字段的输入对象。服务端校验请求和响应，单个动作请求和响应分别限 64 KiB 和 1 MiB。错误响应为 `{"error":"code"}`。JSON 响应带 `Cache-Control: no-store`。

| 状态码 | 错误码 | 条件 |
| --- | --- | --- |
| 400 | `invalid_input` | JSON、请求体或动作参数不符合契约 |
| 401 | `authentication_required` | 需要有效 API Key 或受支持的会话凭据 |
| 403 | `forbidden` | scope、策略或浏览器源检查失败 |
| 404 | `not_found` | 动作未注册、未激活、已卸载或未向当前凭据类型开放 |
| 405 | `method_not_allowed` | HTTP 方法与路由不匹配，响应带 `Allow` |
| 413 | `payload_too_large` | 请求体超过 64 KiB |
| 415 | `unsupported_media_type` | 请求体媒体类型有误 |
| 500 | `internal_error`、`invalid_output` 或 `catalog_too_large` | 执行异常、结果无法序列化或未通过结果 Schema，或者响应超限 |
| 503 | `authorization_unavailable` | 身份或策略提供者缺失、失效或中途变更 |

领域错误只返回[协议允许的错误码](../../packages/action-protocol/errors.js)及对应 HTTP 状态。例如 `protected_container` 返回 `403`，`device_unavailable` 返回 `503`。上游引擎故障在动作边界映射为 `503`。

浏览器和自动化调用都应检查返回结果。CLI 与 MCP 对有副作用的请求只提交一次。客户端超时或取消时，宿主可能已经接受操作，重试前应先确认业务状态。

## CLI

运行 `npm ci --ignore-scripts` 后，从项目根用 `node ./packages/ai-client/bin/cordiss.mjs` 启动本地 CLI。npm 工作区也链接命令 `cordiss`。以下示例假设宿主已启动、Shell 已经从密钥管理器注入 `CORDISS_API_KEY`，且 Key 含 `actions:discover` 和 `example:read`。

```sh
npm exec --offline -- cordiss --help
npm exec --offline -- cordiss status
npm exec --offline -- cordiss hello
npm exec --offline -- cordiss actions list
npm exec --offline -- cordiss actions run example.hello
```

`cordiss model-gateway help` 另行输出模型服务网关的离线 JSON 接入说明；它既不调用动作 API，也不读取凭据或连接服务。模型网关使用在「模型服务 → 访问密钥」创建的独立密钥，而不是此处的 `CORDISS_API_KEY`。具体模型、请求格式和能力边界见[模型服务说明](../../plugins/model-services/README.md)。

- URL 优先级为 `--base-url`、`CORDISS_BASE_URL`、配置文件的 `baseUrl`、默认值 `http://127.0.0.1:3000`。用 `--config` 或 `CORDISS_CONFIG` 指定配置文件，默认查找 `$XDG_CONFIG_HOME/cordiss/cli.json` 或 `~/.config/cordiss/cli.json`。在支持权限检查的系统上，配置文件必须是当前用户拥有的私有普通文件，例如权限 `0600`。配置形如 `{"baseUrl":"http://127.0.0.1:3000"}`。
- CLI 通过 `CORDISS_API_KEY` 或 `--api-key-stdin` 读取动作 Key。后者从非终端 stdin 读取一行，可与 `--input-file` 配合。`--input-stdin` 用于接收动作参数，此时 Key 从环境读取。无输入选项时使用空对象。动作输入文件和管道采用 UTF-8 JSON。
- 明文 HTTP 用于回环地址。远程连接使用 HTTPS 和 `--allow-remote`。公开命令省略认证头，共享客户端拒绝 HTTP 重定向。将凭据注入可信的目标进程，配置文件只存地址。
- 成功在 stdout 输出一行 `{"ok":true,"data":...}`。失败在 stderr 输出 `{"ok":false,"error":{"code":"...","message":"...","status":403}}`。HTTP 状态存在时才写入 `status`。帮助是纯文本。
- 退出码 `0` 表示成功，`1` 表示内部错误，`2` 表示命令、配置或本地输入错误，`3` 表示认证或权限不足，`4` 表示 HTTP 或响应错误，`5` 表示连接失败或超时。服务器提供的任意错误文本不会显示在 CLI 输出中。

## MCP stdio

在 MCP 客户端将 `command` 设为 Node.js 22，参数为项目的 `packages/ai-client/bin/mcp.mjs` 绝对路径。用客户端的运行环境注入 `CORDISS_API_KEY`，并按需要设置 `CORDISS_BASE_URL`。stdio 的 stdin 保留给 MCP 消息。也可传入 `--base-url`、`--config` 或 `--allow-remote`。stdout 专用于 MCP 协议，启动诊断走 stderr。

适配器使用官方 TypeScript SDK，验证了 MCP `2026-07-28` 每请求版本元数据、`server/discover` 和 `2025-11-25` 的 stdio 初始化。工具名为动作 ID，描述和两份 Schema 来自宿主动作目录。适配器用同一个 Key 重新获取工具目录，随后向宿主提交调用。宿主再独立核对当前权限和 Schema。 [MCP 版本兼容性](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning) · [MCP 工具](https://modelcontextprotocol.io/specification/2026-07-28/server/tools) · [stdio 传输](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/stdio)

每个 stdio 进程的调用令牌桶容量为 20，每秒恢复一个令牌。成功工具调用携带结构化结果和 JSON 文本。宿主调用失败通过 `isError` 返回脱敏后的错误。目录请求失败时 MCP 返回协议错误，错误数据含可识别的 CordisS 错误码。

## 自动化验收

```sh
npm ci --ignore-scripts
npm test
```

测试启动真实 Cordis 宿主和回环 HTTP 服务，运行 CLI 子进程和 MCP 客户端，使用合成账号验证凭据撤销和动作权限。独立 npm 插件在临时目录打包、安装后走相同动作 API。参见[独立插件示例](../../examples/readonly-plugin/)。
