# 模型网关 HTTP 接口

设 `BASE=<当前 CordisS 站点 origin>/v1/plugins/model-services/v1`。从用户的安全配置读取**模型 API Key**，通过 `Authorization: Bearer <模型 API Key>` 传递给此实例。

## 发现普通模型

```sh
curl --fail --silent --show-error \
  -H "Authorization: Bearer ${MODEL_GATEWAY_KEY}" \
  "${CORDISS_ORIGIN}/v1/plugins/model-services/v1/models"
```

`GET {BASE}/models` 返回 `{"object":"list","data":[{"id":"…","object":"model",...}]}`。从 `data[].id` 选择模型。同名模型可使用列表返回的 `cordiss:<上游标识>:<模型>` 选择来源。

## 发起文本请求

对支持 Chat Completions 的模型，向 `POST {BASE}/chat/completions` 发送 JSON：

```json
{"model":"<已授权的模型 ID>","messages":[{"role":"user","content":"你好"}]}
```

设置 `Content-Type: application/json`。非流式成功响应的回复在 `choices[].message.content`。支持 Responses 的模型可使用 `POST {BASE}/responses`，请求包含 `model` 与 `input`。按实际模型支持的协议选择接口。

## 发现专项能力

| 需求 | 相对于 BASE 的请求 |
| --- | --- |
| Fish 网页套餐异步语音合成 | `GET /audio/speech/models` |
| Fish 网页套餐转写、图片和视频 | `GET /fish-mcp/models` |
| PixAI | `GET /pixai/models` |
| 统一桥接的能力与适配器 | `GET /bridge/capabilities` |

读取网关错误体的 `error.code`。401 时检查 Key，403 时检查模型权限，404 时重新查询模型或任务 ID，429 时按错误码检查额度或请求频率。生成请求中断后先核对任务或用量，再决定是否重试。
