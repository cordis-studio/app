---
name: cordiss-service-discovery
description: 从指定 CordisS 实例查找服务指南、接口和 Skill，并选择当前任务所需的访问方式。
---

# 发现服务并接入

1. 从用户提供的站点读取 `/docs/index.json` 或[原文目录](/docs/raw/)。保留这个站点的协议、主机名和端口。
2. 根据服务的 `id`、`title` 和 `pages` 选择资料。请求页面的 `raw` 链接即可取得文档原文。服务提供 Skill 时，先核对其 `description`。
3. 对照服务指南确认账号、所需凭证类型和访问范围。密钥由用户的环境或凭证管理器提供。阅读文档本身无需密钥。
4. 只需读取说明时，到此即可。需要调用平台动作时，用带 `actions:discover` 的平台 API Key 请求 `GET /v1/actions`，按返回的动作 ID 和参数结构操作。涉及付费用量或写入时以用户的实际任务为准。
