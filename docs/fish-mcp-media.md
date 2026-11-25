# Fish Audio 网页套餐：转写、图片和视频

Fish Audio 网页套餐通过官方 MCP 使用网页积分，与 Fish 开发者 API 钱包分别计费。管理员连接网页套餐后，网关从 MCP 工具定义及模型目录读取转写、图片和视频模型；管理员在“模型集合”中选择对应上游和模型，再分配给用户。访问密钥和用户额度仍分别限制调用。上游账号实际权限、模型兼容性和价格以 Fish 返回结果为准。

以下路径相对于 `/v1/plugins/model-services/v1`；所有请求使用 `Authorization: Bearer <模型服务访问密钥>`，不是 Fish 凭据。`GET /fish-mcp/models` 返回当前密钥可用的网页套餐转写、图片和视频模型；同名模型可使用返回的 `cordiss:<上游标识>:<模型>` 指定来源。已有网页套餐合成模型仍使用 `/audio/speech/tasks`。

## 语音转写

`fish-mcp-asr-pro` 和 `fish-mcp-asr-flash` 等标识从上游可选项同步。原生形状使用 `POST /fish-mcp/transcriptions`：

```json
{"model":"fish-mcp-asr-pro","audio_url":"https://example.com/audio.wav","language":"zh","timestamps":true}
```

`audio_url` 须为 Fish 能访问的 HTTPS 地址；语言提示和时间戳仅在上游模型支持时传入。返回 `object: "speech_to_text"`、`text`，请求时间戳时可包含 `segments`。不要在 URL 或日志中放入不应提供给 Fish 的凭据。

本地音频可使用 OpenAI 兼容的 `POST /audio/transcriptions` multipart `file` 和 `model` 字段，或使用统一 `POST /bridge` 的 `speech_to_text`，JSON Base64 或 multipart `request` + `file`；网关先取得 Fish 临时上传地址并上传，单文件上限 20 MiB。Fish 不支持的 `prompt` 或不兼容参数会报错，不会静默忽略。转写会消耗网页套餐积分，并计入用户音频请求额度。

## 图片和视频

1. `POST /fish-mcp/media/model-info`，请求 `{"model":"...","media_type":"image"}` 或 `"video"`，读取模型操作和参数结构。
2. 有参考文件时，以原始二进制请求 `POST /fish-mcp/uploads`，设置 `X-Model`、`X-Media-Kind: image|video`、`Content-Type` 和准确的 `Content-Length`。返回的 `id` 属于当前用户，可用于请求中的 `inputs`；单文件上限 20 MiB。支持的输入格式与上游工具定义一致的常见图片、视频和音频格式。
3. `POST /fish-mcp/media/estimates`，例如 `{"model":"...","operation":"t2i","prompt":"...","parameters":{},"count":1}`。视频可使用 `t2v`、`i2v` 等服务商返回的操作；参考输入写为 `"inputs":[{"role":"startFrame","id":"cmi_..."}]`。返回报价积分和短期有效的 `quote_id`，不会提交生成。
4. `POST /fish-mcp/media/tasks`，使用与报价完全相同的参数，加上 `quote_id` 和 16–128 位 `idempotency_key`。网关将报价和参数绑定到当前密钥，Fish 在扣费前再次检查价格。重复相同请求会返回同一个本地任务，不会自动提交新的计费任务。
5. 使用 `GET /fish-mcp/media/tasks/{id}` 查看状态；完成后根据 `outputs` 的 `index` 请求 `GET /fish-mcp/media/tasks/{id}/files/{index}`。网关检查用户、模型集合和上游授权，下载时不向调用者暴露上游文件地址。

`starting`、`submitting` 和 `running` 表示进行中，`completed` 表示结果可下载；`failed` 表示失败，`outcome_uncertain` 表示上游提交结果不明，`result_unavailable` 表示当前无法识别结果。结果不明时先在 Fish 网站核对，避免再次扣费。状态轮询遵循服务商间隔，图片至少 20 秒，视频至少 60 秒。

视频请求必须能从上游报价的参数中确定时长，以便预留和结算平台的视频秒数额度；无法确定时长的操作会返回 `unsupported_parameter`，不会绕过额度。参考素材只能使用当前用户经网关上传的输入，不能引用其他用户的上游对象。Fish 的模型、参数和支持操作可能变化。
