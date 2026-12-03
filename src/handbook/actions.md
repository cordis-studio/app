# 平台动作接口

以本文档 URL 的 origin 为服务地址，保留 HTTPS 端口。文档和 `GET /v1/status` 可以匿名读取。调用平台动作时使用用户提供的**平台 API Key**，在 `Authorization: Bearer <平台 API Key>` 中传递。

## 发现

请求 `GET /v1/actions`。Key 需要 `actions:discover`，响应为 `{"actions":[...]}`。每项包含 `id`、`description`、`inputSchema`、`outputSchema` 和 `readOnly`。按当前响应选择动作并校验输入，目录只包含这个 Key 能发现的动作。

## 调用

向 `POST /v1/actions/{id}` 发送 `Content-Type: application/json` 和 `{"input":{...}}`。成功响应为 `{"result":...}`。例如，发现结果包含 `device.status` 且用户要查看设备状态时，使用 `POST /v1/actions/device.status`，请求体为 `{"input":{}}`。

| 响应 | 下一步 |
| --- | --- |
| 400 | 根据 `inputSchema` 修正参数 |
| 401 | 检查平台 Key 的有效期和 Bearer 头 |
| 403 | 核对 Key 的权限范围和账号的授权 |
| 404 | 重新查询动作目录，确认当前插件和动作可用 |
| 503 | 读取返回的 `error`，区分授权服务或目标服务暂不可用 |

对于会写入数据的动作，客户端中断后先核对原操作的状态。需要模型推理时，从 [AI 目录](/docs/ai/)找到该实例启用的模型服务说明，再使用模型 API Key。
