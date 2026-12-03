---
name: cordiss-model-gateway
description: 在用户指定的 CordisS 实例中发现获准使用的模型，并为兼容客户端配置网关。
---

# 配置模型网关

1. 读取同目录的[模型接入指南](guide.md)。从文档 URL 取站点 origin，Base URL 为该 origin 加 `/v1/plugins/model-services/v1`。
2. 从用户提供的安全环境中读取模型 API Key。凭证只发往该实例的模型接口。
3. 携带 `Authorization: Bearer <模型 API Key>` 请求 `GET /models`。需要 Fish 或 PixAI 时，查询指南列出的专用发现接口。
4. 给客户端配置实际返回的模型 ID 和对应协议。目录查询可以用于验证接入，生成请求按实际用量计费。
5. 连接错误先核对局域网可达性和证书。认证或权限错误请核对凭证类型与模型集合。
