---
name: cordiss-model-gateway
description: 使用或配置 CordisS 模型服务网关，核对访问密钥、模型权限和支持的文本、媒体及服务商接口；平台动作 CLI 或插件开发任务不适用。
---

# CordisS 模型网关

先确认目标是当前 CordisS 安装，而不是直接调用模型厂商。网关以实际宿主 origin 加 `/v1/plugins/model-services/v1` 为基础地址。`cordiss model-gateway help` 离线输出机器可读的接口、认证及限制；它不连接宿主或读取凭据。以当前项目的 [模型服务说明](../../../plugins/model-services/README.md)和实际插件版本为准。

- 使用模型服务的访问密钥发送 `Authorization: Bearer ...`。它不同于厂商上游密钥，也不同于「我的 → API Key」中的 CordisS 动作密钥；不要从现有配置猜测、打印或记录密钥。管理员启用上游并为用户开通模型服务后，获准用户可以在「模型服务 → 访问密钥」创建自己的密钥，完整密钥只显示一次。
- `GET /models` 返回该密钥可见的已启用普通模型，不保证每个模型支持所有协议。PixAI 使用 `GET /pixai/models`，Fish Audio 网页套餐异步语音使用 `GET /audio/speech/models`。还要核对模型能力、用户和密钥权限及额度。
- Fish 网页套餐的转写、图片和视频使用 `GET /fish-mcp/models`，需要先在模型集合分配到具体用户，再受用户与访问密钥的限制。转写可使用 `/bridge`、`/audio/transcriptions` 或 `/fish-mcp/transcriptions`；图片与视频先通过 `/fish-mcp/media/estimates` 报价，再按同一参数和幂等键提交任务。上传和任务查询见 [Fish 媒体接口](../../../docs/fish-mcp-media.md)。
- 同名模型可以属于不同上游。普通模型在 Responses、Chat Completions、Messages、Embeddings 或 JSON 图片生成请求中可用 `cordiss:<服务商标识>:<原模型名>` 指定上游；同名时可从 `GET /models` 或上游详情取得标识。直接填写原模型名时按上游添加顺序匹配；模型权限中的原模型名适用于所有匹配的上游，指定标识可限定上游。
- 选择与调用方和上游相匹配的接口；`/bridge` 统一文字转语音、语音转写、文字识别和网络搜索／读取，具体适配器及请求格式见[统一桥接](../../../docs/model-service-bridge.md)。PixAI 与 Fish 网页套餐分别看 [PixAI 任务](../../../docs/pixai-model-services.md)和 [Fish 语音任务](../../../docs/fish-mcp-speech.md)。
- DeepSeek 的搜索、网页读取、OCR、语音转写和语音合成可用 `/bridge` 或保留原生格式的工具接口，不是额外对话模型；查询 `/deepseek/tools` 并按[DeepSeek 工具说明](../../../docs/deepseek-gateway-tools.md)检查工具标识权限、请求额度、格式与计费。模型内置网络工具通过 Responses 的 `tools` 字段传递。
- 平台额度不是服务商账单或费用上限。生成请求可能产生用量；提交中断并不证明上游未接收，先核对任务或记录，不盲目重试。不要把模型权限、余额或已实现能力从示例模型推断到其他服务商。
