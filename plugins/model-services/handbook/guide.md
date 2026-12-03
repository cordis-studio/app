# 连接模型网关

1. 请管理员在「模型服务 → 模型集合」中为你的账号或用户组分配所需模型，并设置额度。
2. 打开[我的 → 凭证](/app/plugins/identity/me?tab=credentials)，选择「新建凭证 → 模型 API Key」。把创建时显示的完整密钥保存到客户端的密钥栏。
3. 在支持自定义地址的客户端中，把 Base URL 填为当前 CordisS 站点地址加 `/v1/plugins/model-services/v1`。也可以从[网关概览的使用帮助](/app/plugins/model-services/overview?gateway-help=1)复制完整地址。
4. 在客户端刷新模型列表，选择已授权、支持该客户端协议的模型。生成内容会使用相应额度。

如果客户端提示密钥无效，检查选用的凭证类型和有效状态。如果登录后无法创建模型 Key，或看不到所需模型，请管理员核对你的模型集合和额度。
