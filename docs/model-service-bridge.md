# 模型服务统一桥接

模型服务在保留各协议原有入口的同时提供统一桥接入口。客户端请求按能力解析，再由上游适配器转换；权限、模型范围和额度由网关共用。当前覆盖文字转语音、语音转写、文字识别、网页搜索和网页读取；文本生成、图片和视频继续使用各自的协议入口。

## 统一请求与响应

`POST /v1/plugins/model-services/v1/bridge` 使用模型网关访问密钥作为 `Authorization: Bearer <key>`，请求 `Content-Type: application/json`。例如：

```json
{
  "capability": "text_to_speech",
  "model": "s2.1-pro-free",
  "input": { "text": "你好，客厅温度是二十四度。" },
  "output": { "voice": "你的音色模型ID", "format": "mp3", "speed": 1.0 },
  "adapter_options": { "fish-audio": { "latency": "balanced", "sample_rate": 44100 } }
}
```

上例的 `capability` 为 `text_to_speech`；`model` 是已配置并授权的模型或工具标识；`input.text` 是非空字符串；`output.voice` 是所选服务的音色标识字符串。音色标识的字段是统一的，但不同服务的音色本身并不等价。`output.format` 可为 `mp3`、`opus`、`aac`、`flac`、`wav` 或 `pcm`，默认 `mp3`；每个上游仍可能只支持其中一部分。`output.speed` 可选，通用范围是 0.25–4.0，实际范围按适配器限制。未知字段会被拒绝，不会悄悄丢弃。

成功时直接返回音频字节流，`Content-Type` 保留上游提供的有效媒体类型，否则为 `application/octet-stream`。客户端可按接收顺序读取 HTTP 分块并立即播放，也可收齐后保存；它不需要解析厂商 JSON、事件帧或 base64。容器、采样率和 PCM 编码由选定上游决定，同名格式不保证音频字节或默认采样率一致。该入口需要完整文本，不支持逐 token 输入、双向 WebSocket、SSE、时间戳或混合文本和音频的事件流。

错误保持模型网关的 JSON 格式，例如 `{"error":{"message":"unsupported_parameter","type":"gateway_error","code":"unsupported_parameter"}}`。无效密钥、未授权模型、额度不足分别返回 401、403、429；无匹配模型返回 404；上游失败或统一接口收到 JSON／文本而非音频时返回 502。未知能力返回 `unsupported_capability`，不可表达的字段或格式返回 `unsupported_parameter`。上游错误详情与凭据不转发给调用方。

### 通用字段和适配器专用字段

`adapter_options` 可省略，也可包含且仅包含一个适配器名称及其参数对象。它声明希望使用该适配器：同一模型有多个上游时，网关在已启用、允许该模型的上游中选择第一个匹配的适配器；找不到匹配适配器但存在其他上游时返回 `adapter_mismatch`。省略时按上游添加顺序选择第一个支持该模型的来源。`cli-proxy` 使用 `openai-compatible` 适配器；此名称描述协议，具体 CLI Proxy 服务是否提供语音仍取决于其上游。

通用字段始终是权威来源。专用参数不得再次设置 `model`、`input`/`text`、`voice`/`reference_id`、`format`/`response_format` 或 `speed` 等对应字段；出现冲突返回 `parameter_conflict`，即使两个值相同也不覆盖。其他未知专用字段返回 `unsupported_parameter`，不会忽略。

- `fish-audio`：支持 `latency`（`normal`、`balanced`、`low`）、`sample_rate`、`temperature`、`top_p`、`chunk_length`、`normalize`、`language`、`mp3_bitrate`、`opus_bitrate`、`volume` 和 `normalize_loudness`。语速范围是 0.5–2.0，格式为 `mp3`、`wav`、`pcm`、`opus`。采样率、码率与格式不匹配时返回 `unsupported_parameter`。通用语速和专用音量一起组成 Fish 的 `prosody`。
- `openai-compatible`：支持 `instructions`，会原样发送给上游；`tts-1` 和 `tts-1-hd` 不支持此项。兼容服务可能不支持 OpenAI 的所有扩展，需以实际上游为准。
- `deepseek`：文字转语音使用 `deepseek-tool-tts`，音色为 `stella` 或 `tide`，格式必须明确选择 `wav` 或 `pcm`，不支持调整语速；专用选项可填写 `filter_markdown`。对应的原生参数通过 `/deepseek/tts` 使用。

适配器专用字段仅发给对应适配器；当目标适配器不匹配时会报错，不会丢弃。不要把多个厂商的专用字段放在一次请求里。参数和格式的可用性最终还取决于模型和服务商账号。

## 转写、文字识别和网络工具

`GET /bridge/capabilities` 返回网关实现的能力和适配器类型；它不保证某个账号或模型已启用。以下请求同样使用 `POST /bridge`，根据 `capability` 和获授权的 `model` 或工具标识选择上游：

```json
{"capability":"web_search","model":"deepseek-tool-search","input":{"query":"DeepSeek API","limit":5,"include_content":false}}
```

`web_fetch` 使用 `input.url`；`web_search` 使用 `input.query`、可选的 `limit` 和 `include_content`。当前这两种能力接入 DeepSeek；搜索结果统一返回 `object: "web_search"` 和 `results`，网页读取返回 `object: "web_fetch"`、`url`、`title` 和 `content`。DeepSeek 搜索专用的 `ori_question`、`localization` 可放入 `adapter_options.deepseek`。

`speech_to_text` 接入 OpenAI 兼容转写和 DeepSeek ASR，返回 `object: "speech_to_text"`、`text` 及可得的 `duration_seconds`。`text_recognition` 当前接入 DeepSeek OCR，返回 `object: "text_recognition"`、合并的 `text` 和按页的 `pages`；每页的 `complete` 标明是否完整。OCR 可用 `input.mode: "text"` 或 `"layout"`。转写的 `input.language` 和 `input.prompt` 仅传给支持它们的 OpenAI 兼容上游；DeepSeek 不支持时明确报错。

文件可在 JSON 中以 `input.file: {"data":"<标准 Base64>","filename":"audio.wav","mime_type":"audio/wav"}` 提供；整个 JSON 请求最多 4 MiB。较大的文件可向同一个 `/bridge` 发送 `multipart/form-data`：一个名为 `request` 的字段放上述 JSON 请求（`input` 中不再包含 `file`），一个名为 `file` 的字段放文件，整体最多 24 MiB。DeepSeek ASR 文件上限仍为 8 MiB；需要更大 OCR 文件时可使用 DeepSeek 原生形式的 `/deepseek/ocr`，上限为 100 MiB。网关不会将文件保存在用量记录中。

例如 multipart 转写的 `request` 字段为 `{"capability":"speech_to_text","model":"deepseek-tool-asr","input":{}}`；JSON OCR 可使用 `{"capability":"text_recognition","model":"deepseek-tool-ocr","input":{"file":{"data":"<Base64>","filename":"page.pdf","mime_type":"application/pdf"},"mode":"text"}}`。不受支持的字段、格式或上游会明确报错，不静默丢弃。

## 接入 Fish Audio

在“模型服务 → 上游服务”添加 `Fish Audio`，基础地址填写 `https://api.fish.audio/v1`，填入 Fish Audio 自己的 API 密钥并勾选音频能力。模型标识必须从 `s2-pro`、`s2.1-pro`、`s2.1-pro-free`、`drama-3`、`s3-pro` 中选择；网关限制为已核对的标识，因为 Fish 对未知模型可能回退到其他模型。可在其音色库或自有声音中取得音色模型 ID。上游凭据由平台加密存储，不会返回给客户端。

除统一入口外，也可继续使用 `POST /v1/plugins/model-services/v1/audio/speech`：当模型被路由到 Fish 时，将 OpenAI 形状的 `input`、`voice`、`response_format` 和 `speed` 转换为 Fish 的 `text`、`reference_id`、`format` 和 `prosody.speed`，并支持顶层 `latency`、`sample_rate`。Fish 不支持等价转换的 `instructions`、SSE 和其他字段会被拒绝。原本就路由到 OpenAI 兼容上游的请求保持原样透传，避免破坏现有客户端。

需要 Fish 特有 JSON 参数、多说话人 `reference_id` 数组等功能时，可使用独立的 `POST /v1/plugins/model-services/v1/fish/tts`，请求为 Fish 原生 JSON 并额外提供 `model` 字段；网关将该字段用于上游 `model` 请求头，其余 JSON 字段原样发送。此入口只路由到 Fish 上游，仍执行访问密钥、模型权限和音频额度检查。内联参考音频需要 MessagePack，当前 JSON 入口会拒绝非空 `references`；音色创建、语音克隆管理和 Fish 双向 WebSocket 尚未接入。

## 已实现的转换与边界

| 客户端入口 | 上游 | 当前行为 |
| --- | --- | --- |
| 统一 `bridge` 文字转语音 | OpenAI 兼容 | 转换通用字段和支持的专用字段，流式返回音频 |
| 统一 `bridge` 文字转语音 | Fish Audio | 转换通用字段和支持的专用字段，流式返回音频 |
| 统一 `bridge` 文字转语音 | DeepSeek | `deepseek-tool-tts` 转换为原生 TTS，支持 WAV 和 PCM |
| 统一 `bridge` 语音转写 | OpenAI 兼容、DeepSeek | 接收文件并返回统一文本与可得的时长 |
| 统一 `bridge` 文字识别、网页搜索与读取 | DeepSeek | 转换通用字段并规范化结果 |
| OpenAI `audio/speech` | OpenAI 兼容 | 原请求透传 |
| OpenAI `audio/speech` | Fish Audio | 转换上述可对应的语音字段；不兼容字段报错 |
| Fish `fish/tts` | Fish Audio | 原生 JSON 参数透传；不支持内联音频与 WebSocket |
| PixAI `pixai/...` | PixAI | 独立异步图片、图生视频及参考图视频任务；详见 [PixAI 模型服务接入](pixai-model-services.md) |
| Chat、Responses、Anthropic Messages、Gemini、图片、视频 | 对应已接入的协议 | 使用现有各自的入口；Fish TTS 不伪装为转写服务 |

Fish HTTP 本身支持完整文本输入和分块音频输出；实时逐段输入文字是独立 WebSocket 协议，当前未桥接。参见 [Fish Audio TTS 接口](https://docs.fish.audio/api-reference/endpoint/openapi-v1/text-to-speech) 和 [实时流式说明](https://docs.fish.audio/features/realtime-streaming)。2026-11-20 已通过本机统一入口、真实 Fish Audio `s2.1-pro-free`、官方示例音色和短文本验证 MP3 分块返回；其他格式、音色和原生扩展目前仅通过模拟上游验证。

## 额度和扩展

绑定用户的密钥受用户启用状态、`device:read`、模型范围和音频请求额度约束；多个密钥共享用户额度。请求经过参数和适配器检查后预留一次音频请求，上游接受后计入一次；接收音频期间客户端取消也计一次。上游失败或接受状态不确定时保留预留，供管理员对账；额度不是服务商账单的费用上限。旧版未绑定密钥保留原有行为，不自动获得用户级额度。

新增客户端协议时，添加对应的解析器并生成能力内部表示；新增服务时，为该能力实现独立上游适配器；新增能力时，为其增加解析、执行、结果语义和测试。语音的通用入口分发在 `bridge-contract.js`，请求和上游适配在 `speech-providers.js`，现有网关负责安全、额度和流式传输。不能表达的能力使用独立入口或明确报错，不伪装成兼容。新增适配器应测试参数映射、专用参数与通用字段冲突、非流式和分块、取消、认证、模型权限、额度与失败行为。
