---
name: cordiss-service-discovery
description: 在指定的 CordisS 实例上按任务发现 AI 接入文档与 Skill，并确定所需凭证。
---

# 发现服务并接入

1. 读取用户提供的 [AI 原文目录](/docs/ai/)。程序可以读取同站点的 [AI JSON 索引](/docs/ai/index.json)，从 `services[].pages[]` 中选择资源。保留目标站点的协议、主机和端口。
2. 根据服务 ID、标题和 `kind` 选择所需资料。直接 GET 其 `raw` URL。`kind: "skill"` 的资源带有 YAML 头部，先核对 `description`；其他资源可提供调用协议或参数表。
3. 读取所选的接入说明，再选择那个服务要求的凭证。发现文档无需凭证。调用服务时从本机安全环境获得用户提供的凭证。
4. 平台动作按[动作接口说明](actions.md)查询当前授权和参数。执行推理、转发或写入时，以当前用户委托的任务和相应权限为准。
