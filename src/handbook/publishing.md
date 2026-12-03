# 为服务登记文档

受信任的 SDK 插件在自己的 `cordiss.plugin.json` 顶层声明 `documentation`。下面的片段为一个服务登记使用指南和 Skill。

```json
{
  "documentation": {
    "title": "示例服务",
    "pages": [
      { "path": "guide.md", "title": "使用指南" },
      { "path": "SKILL.md", "title": "连接此服务" }
    ]
  }
}
```

将文件放在插件包的 `handbook/` 目录，如 `handbook/guide.md`，并把 `handbook` 加入 npm 包的 `files`。路径支持子目录和 UTF-8 编码的 `.md`、`.txt`、`.json` 文件，URL 使用声明的路径和插件 ID。文件名为 `SKILL.md` 的资料会标为 Skill。相邻文档可以用相对链接互相引用。

启用插件后，宿主把这份资料同时发布在 `/docs/services/<插件 ID>/` 和 `/docs/raw/<插件 ID>/`。更新文档和更新该插件使用相同的发布流程。停用插件时，目录和直链一起撤下。

这里登记的是实例访问者可以匿名阅读的资料。示例中的个人凭证和订阅链接用占位符表示。
