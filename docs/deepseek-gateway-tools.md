# DeepSeek 独立工具

DeepSeek 官方上游启用并配置密钥后，网关提供网页搜索、网页读取、文字识别、语音转写和语音合成。这些是独立工具，不是 DeepSeek 的额外对话模型。对应介绍、接口和参考价格可在上游详情的“工具”标签查看；价格以[官方定价](https://api-docs.deepseek.com/quick_start/pricing/)为准。

以上五种能力也可使用[统一桥接接口](model-service-bridge.md)的 `POST /bridge`，通过 `capability` 指定任务；下文的 `/deepseek/...` 入口保留 DeepSeek 原生请求和响应格式。语音合成与转写还可分别使用 OpenAI 兼容的 `/audio/speech` 和 `/audio/transcriptions`，将 `model` 设为对应工具标识。

下面的 `BASE` 指 CordisS 模型网关地址，例如 `http://127.0.0.1:3000/v1/plugins/model-services/v1`。请求使用模型服务的访问密钥 `Authorization: Bearer <MODEL_GATEWAY_KEY>`，不是 DeepSeek 上游密钥。`GET $BASE/deepseek/tools` 只返回该密钥获准使用的工具。用户或密钥设置了模型白名单时，需要分别加入 `deepseek-tool-search`、`deepseek-tool-fetch`、`deepseek-tool-ocr`、`deepseek-tool-asr`、`deepseek-tool-tts` 中需要的工具标识。多条 DeepSeek 上游可用查询参数 `?upstream=<服务商标识>` 选择；不指定时按上游顺序选择。白名单也可使用 `cordiss:<服务商标识>:<工具标识>` 将工具权限限制在指定上游；此时请求必须带相应的 `upstream` 参数。

工具调用计入用户的“工具请求额度”；语音合成和转写也计入“音频请求额度”。这些额度按请求数统计，不是费用上限。请求中断或上游出错时会保留待核对记录，避免将可能已经发生的费用当成零。调用内容与上传文件不会写入用量记录。

## JSON 工具

网页搜索：`POST $BASE/deepseek/search`，例如 `{"query":"DeepSeek API","count":5,"need_content":false}`。网页读取：`POST $BASE/deepseek/fetch`，例如 `{"url":"https://example.com/"}`。二者的直接 API 按成功请求计费；参数与结果参见[官方 Search & Fetch 说明](https://api-docs.deepseek.com/guides/search/)。

语音合成：`POST $BASE/deepseek/tts`，例如 `{"text":"你好","voice_id":"stella","format":"wav"}`。支持 `stella`、`tide` 和 `wav`、`pcm`；响应是音频流。单次请求的长度、字符计费及 WebSocket 与 HTTP 差异见[官方语音合成说明](https://api-docs.deepseek.com/guides/tts/)。网关当前提供完整文本的 HTTP 方式。

## 文件工具

语音转写：`POST $BASE/deepseek/asr`，使用 `multipart/form-data` 的 `file` 字段上传 16 位 PCM WAV 或 Ogg Opus；官方限制单文件 8 MiB、120 秒。参见[官方语音转写说明](https://api-docs.deepseek.com/guides/asr/)。

文字识别：`POST $BASE/deepseek/ocr`，使用 `multipart/form-data` 的 `file` 和 `purpose` 字段；`purpose` 为 `text_recognition` 或 `rich_layout_recognition`。支持图片、PDF、Word 和 PowerPoint，官方限制文件 100 MiB、1000 页；网关对单次 JSON 响应限制为 32 MiB。参见[官方 OCR 说明](https://api-docs.deepseek.com/guides/ocr/)。

## 模型内置网络工具

现有 Responses 入口可将 `deepseek_web_search` 和 `deepseek_read_url` 作为 `tools` 原样传给 `deepseek-flash`，例如 `{"model":"cordiss:deepseek:deepseek-flash","input":"…","tools":[{"type":"deepseek_web_search"}]}`。这与上述单独的 Search / Fetch API 是不同计费方式；使用限制和格式见[官方 Web Tools 说明](https://api-docs.deepseek.com/guides/web_tools/)。
