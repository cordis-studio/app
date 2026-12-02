# Fish Audio 网页套餐语音任务

Fish Audio 官方 MCP 的语音生成使用网站套餐积分，与开发者 API 额度是两条独立计费路径。[Fish Audio 官方说明](https://docs.fish.audio/overview/mcp)说明了计费与授权范围；授权页面显示的权限可能包含语音、转写、图片和视频。本插件目前只通过这条路径提供文字转语音，不代表已经接入其他能力。

**验证状态：真实账户已验证授权、令牌续期、短文本生成和 MP3 音频；隔离网关使用该次生成的任务完成了查询和下载。异步提交路径、长任务与多个片段目前仅通过模拟服务验证，生产环境仍需发布后验收。**

## 连接

在“模型服务 → 上游服务”使用“连接 Fish Audio”。宿主验证过的 HTTPS 入口，或显式启用安全开发例外的本机回环 HTTP 入口，可以使用自动返回；其他环境可使用手动回调，授权后复制地址栏中的完整回调地址并粘贴回来。远程访问优先使用受信 HTTPS。反向代理应避免记录 OAuth 回调地址中的查询参数。

对于启用了受保护内部代理的 NAS 部署，启动环境可显式设置 `CORDISS_FISH_MCP_EGRESS=1`，让 Fish MCP 授权和 MCP 请求使用该代理；此设置只允许 Fish 的固定授权和 MCP 地址，不修改系统代理或其他服务的路由。设置后若内部代理未配置，应用会拒绝启动。上传或下载的独立媒体地址仍使用原有传输路径。

平台只在本机加密状态中保存授权令牌，并在令牌失效后提供重新授权。重新授权保留上游标识、模型分配和用户权限；原授权下创建的任务不会跨新授权读取，避免切换账户或团队后混用任务。断开连接只清除本机令牌；如果需要在 Fish Audio 端撤销授权，请在 Fish Audio 网站操作。

## 任务接口

先将需要的 Fish 网页套餐语音模型加入用户的模型集合，并检查访问密钥的模型限制及音频请求额度。平台从 MCP 工具的模型参数动态读取可选模型；已有的 `fish-mcp-tts` 仍代表上游默认模型。以下路径均相对于 /v1/plugins/model-services/v1 前缀，Bearer 凭据是调用者自己的平台访问密钥。GET /audio/speech/models 列出调用者可用的异步语音模型；它们不会出现在同步客户端使用的 /v1/models 列表中。

提交请求：

~~~http
POST /v1/plugins/model-services/v1/audio/speech/tasks
Authorization: Bearer YOUR_PLATFORM_KEY
Content-Type: application/json

{"model":"s2.1-pro","input":"你好","voice":"VOICE_ID","idempotency_key":"unique-request-00001"}
~~~

input 为非空文字，当前最多 2000 个 UTF-8 字节；voice 可省略，或提供 Fish Audio 音色 ID。model 可使用接口返回的模型或 `cordiss:<上游标识>:<模型>`，具体可选项以实时工具定义为准。当前不接受语速、格式、语言或其他适配器参数。idempotency_key 是调用方为每个请求生成的 16–128 位唯一字符串，可使用字母、数字、点、下划线、波浪线或连字符；同一个密钥及同一个参数组合重复提交会返回同一任务，参数不同时返回冲突。应妥善保留这个值，不要在网络异常后换一个值盲目重新生成。

首次提交返回 HTTP 202 和任务 id。使用同一个平台访问密钥轮询 GET /audio/speech/tasks/{id}，建议间隔至少两秒：

- starting、submitting、running 表示处理中。
- completed 表示可以按顺序下载 clips 指定数量的片段：GET /audio/speech/tasks/{id}/clips/0、.../clips/1，以此类推。每个请求返回一段完整音频；不要假定只有一段。
- failed 表示提交到 Fish Audio 之前的准备步骤失败。检查连接后可创建新的任务。
- outcome_uncertain 表示提交结果不明，平台不会自动重试并保留额度记录。请在 Fish Audio 的语音历史中核对后再决定如何处理；不能仅凭超时判断没有扣费。

目前任务返回的是完整音频文件而非实时流；已有只支持同步 POST /v1/audio/speech 接收单个音频响应的客户端不能直接使用这条任务接口，需要一个负责提交、轮询和播放所有片段的适配器。同步 OpenAI 和 Fish Audio 开发者 API 接口保持原有行为。

平台按音频请求数量实施用户额度，并不等于 Fish Audio 费用或网页积分上限；需要用户额度约束的调用应使用关联该用户的访问密钥。Fish Audio 可能按文本 UTF-8 字节及声音类型计费，实际以其页面和[工具说明](https://docs.fish.audio/overview/mcp/tools)为准。上游音频链接可能是任何持有者都可访问的永久链接；平台不向客户端返回这些链接，并使用受限制的 HTTPS 下载。单片段大小上限为 32 MiB，当前只接受 MP3；在系统返回 fake-IP 的环境，可使用宿主提供的可信 CORDISS_PROXY_DNS_SOCKET 配置查询真实公网地址。
