# PixAI 模型服务接入

PixAI 的图片和视频生成使用异步任务，不等同于同步返回图片的 OpenAI 兼容接口。平台提供独立的 PixAI 任务入口；不将 PixAI 模型伪装为 OpenAI 图片模型，也不自动执行生成。以下示例中的模型与媒体 ID 均需替换为已授权、可用的实际值。

## 配置

在“模型服务 → 上游服务”添加 `PixAI`，接口地址为 `https://api.pixai.art/v2`，填入 PixAI API 密钥并按需勾选图片、视频能力。图片模型填写 PixAI 的 **modelVersionId**，例如 Tsubaki.3 的 `2024383379556065549`；视频模型填写其视频模型 ID，例如 `tbkv1.0.1`。同一上游添加两种模型时，可在“模型能力”中分别限制图片或视频。上游密钥由平台加密保存；插件不会自动读取独立 PixAI CLI 的本机配置。

下面各接口的前缀均为 `http://localhost:3000/v1/plugins/model-services/v1`。使用 `Authorization: Bearer <模型服务访问密钥>`，并由管理员为用户和密钥设置对应的模型及额度。PixAI API 密钥由平台向上游发送，不应提供给普通客户端。

## 图片任务

`POST /pixai/image/create` 接受 PixAI v2 的部分原生字段，返回 `201` 及平台任务 ID：

```json
{
  "modelVersionId": "2024383379556065549",
  "prompt": "一只在窗边睡觉的猫",
  "aspectRatio": "2:3",
  "batchSize": 1,
  "loras": [{ "modelId": "LoRA版本ID", "weight": 0.8 }]
}
```

必填 `modelVersionId` 和 `prompt`；`batchSize` 为 1 或 4，省略按 1。支持 `negativePrompt`、`aspectRatio`、`size`、配对的 `width`/`height`、`mode`、`seed`、`loras`、`contextImages` 和 `promptHelper`。模型、尺寸、模式和 LoRA 兼容性仍由 PixAI 和账号权限决定；LoRA 版本 ID 同样必须在调用者的模型权限范围内。`contextImages` 只接受同一 PixAI 上游中、该用户以前通过平台完成的图片任务产生的媒体 ID，且按 PixAI 当前规则只支持 Tsubaki.3。未列出的参数，包括 `callbackUrl`、`style`、`colorPalette` 和 `sampling`，会被明确拒绝。

## 视频任务

`POST /pixai/frame-video/create` 接受 `model`、`firstFrameMediaId`、可选 `lastFrameMediaId`、`prompt`、`duration`、`mode`、`generateAudio` 和 `audioLanguage`；目前支持 `tbkv1.0.1`、`tbkv1.0`，时长须明确填写 5–15 秒，`generateAudio` 必须明确填写布尔值。`mode` 默认 `basic`。两个帧 ID 必须来自同一用户已完成的本平台 PixAI 图片或海报结果。

`POST /pixai/reference-video/create` 接受 `model`、`referenceImageMediaIds`、`prompt`、`duration`、`ratio`、`mode`、`generateAudio` 和 `audioLanguage`。当前仅允许本人已完成任务的图片作为参考；音频和视频素材引用、用户自行上传以及其他 PixAI 输入路径尚未接入。平台会检查已知模型的图片数量、时长和不兼容参数，但不能保证某模型或会员计划一定可用。

每次请求必须使用允许的模型。平台在调用上游前验证图片数量或视频秒数额度；PixAI 接受创建后按请求数量或时长记入本地额度，任务后续失败不会自动退回本地额度。PixAI 积分另由 PixAI 按其计费规则结算，返回的 `paidQuota`（如有）是上游报告，平台额度不是费用上限。帧视频需要的会员权限、生成配音和高级模式可能影响 PixAI 实际费用。失败、取消或超时不一定证明上游没有创建任务，平台会保留待核对预留，不自动重试。

## 查询和结果

- `GET /pixai/models`：列出当前访问密钥可用的已配置 PixAI 模型和能力。
- `GET /pixai/tasks`：列出当前用户可见的最近 200 个平台 PixAI 任务。
- `GET /pixai/tasks/{id}`：读取任务状态及结果，状态包括 `waiting`、`running`、`completed`、`failed`、`cancelled`。同一任务两次查询至少间隔 1.5 秒；刚创建时 PixAI 短暂返回 404，平台在前 60 秒保留当前状态。
- `GET /pixai/tasks/{id}/media`：任务完成后解析该任务自己的媒体 ID，返回 PixAI 提供的 HTTPS 地址。图片在 `outputs.mediaIds` / `outputs.mediaUrls`；视频在 `outputs.videoMediaId`，海报可能位于 `outputs.mediaIds`。平台不代为获取外部 URL，也不自动保存到用户文件区；PixAI 不保证永久保留媒体，请及时下载。

任务 ID 为平台生成的 `cgp_...` 标识，仅发起密钥或其绑定的同一用户可查询；每次读取都会重新检查账号和模型权限。用户不能用其他用户的媒体 ID 构造参考输入。上游地址或密钥改变后，旧任务会返回 `upstream_changed`，避免将另一个 PixAI 账号的任务当作原任务。当前没有任务取消接口；平台只在客户端查询时访问上游，不做后台轮询。若请求在 PixAI 创建任务后、平台取得任务 ID 前中断，则可能无法自动恢复该次任务，且不能安全地自动重试。

接口、权限隔离、重启恢复、额度、轮询限制和上游失败已用模拟上游测试；本机已核对 PixAI 上游配置及网关的只读模型和任务列表，尚未用真实 PixAI 账号提交图片或视频任务。PixAI 的官方说明见 [功能](https://platform.pixai.art/en/docs/features)、[图片任务](https://platform.pixai.art/en/docs/api-v2/image/createImage)、[图生视频](https://platform.pixai.art/en/docs/api-v2/video/createFrameVideo) 和 [任务查询](https://platform.pixai.art/en/docs/api-v2/task/getTask)。
