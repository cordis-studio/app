# 为服务登记文档

受信任的 SDK 插件在 `cordiss.plugin.json` 顶层声明 `documentation`。按读者给每份资料标明 `audience`。`human` 用于用户操作和开发者阅读的指南，`agent` 用于自动化接入说明、接口定义或 Skill。

```json
{
  "documentation": {
    "title": "示例服务",
    "pages": [
      { "path": "guide.md", "title": "使用指南", "audience": "human" },
      { "path": "api.md", "title": "请求与响应", "audience": "agent" },
      { "path": "SKILL.md", "title": "连接此服务", "audience": "agent" }
    ]
  }
}
```

将文件放在插件包的 `handbook/` 目录，并把 `handbook` 加入 npm 包的 `files`。路径支持子目录和 UTF-8 编码的 `.md`、`.txt`、`.json` 文件。相邻文档可以用相对链接引用同一份接口定义。

文件名为 `SKILL.md` 的资料在索引中带有 `kind: "skill"`。旧包缺少 `audience` 时，这类文件默认归 AI，其他文件默认归人。显式标注优先。

插件启用后，`/docs/` 默认展示使用指南。`/docs/ai/` 提供 AI 文档和 Skill 的原文目录，`/docs/ai/index.json` 提供对应的结构化索引。每篇资料的原文地址为 `/docs/raw/<插件 ID>/<文件路径>`。停用插件时，目录条目和直链一起撤下。

两类资料都可公开阅读。示例中的个人凭证或订阅链接应使用占位符；实际服务调用沿用该服务的授权。
