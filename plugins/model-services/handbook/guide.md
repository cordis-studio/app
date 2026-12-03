# 连接模型网关

将兼容客户端的 Base URL 设为**此文档所在站点**加 `/v1/plugins/model-services/v1`，保留站点的 HTTPS 端口。

管理员在模型集合中给用户或用户组分配模型，并配置可用额度。获准用户在[个人凭证](/app/plugins/identity/me?tab=credentials)中创建「模型 API Key」。将 Key 作为 Bearer 凭证注入调用进程。

## 查询模型

示例中的 `CORDISS_ORIGIN` 是本文档所在站点的 origin，`MODEL_GATEWAY_KEY` 来自安全的本机环境。

```sh
curl --fail --silent --show-error \
  -H "Authorization: Bearer ${MODEL_GATEWAY_KEY}" \
  "${CORDISS_ORIGIN}/v1/plugins/model-services/v1/models"
```

从返回值的 `data[].id` 选择获准使用的模型。聊天可使用相对于 Base URL 的 `POST /chat/completions` 或 `POST /responses`，具体由所选上游支持的协议决定。同名模型可以使用接口返回的 `cordiss:<上游标识>:<模型>` 选择来源。

## 专项能力

| 需求 | 相对于 Base URL 的发现接口 |
| --- | --- |
| Fish 网页套餐异步合成语音 | `GET /audio/speech/models` |
| Fish 网页套餐转写、图片和视频 | `GET /fish-mcp/models` |
| PixAI | `GET /pixai/models` |
| 统一桥接 | `GET /bridge/capabilities` |

生成内容可能产生用量。遇到失败时核对当前用户、模型授权、上游连接及额度。
