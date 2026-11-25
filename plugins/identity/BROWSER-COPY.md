# 身份插件界面文案

以下是宿主启用身份插件前拟同步给用户的简体中文和英文文案，包含界面标签与无障碍名称。账户名、用户组名称、API Key 名称和权限 ID 使用本机数据。首次初始化创建的用户组名称为 `Administrators`。模板中的 `{name}` 和 `{kind}` 分别填入对应名称和当前语言的账户类型。

| 位置 | 简体中文 | English | 用途 |
| --- | --- | --- | --- |
| 模块入口 | 身份与权限 | Identity & access | 打开登录和管理界面，也是页面区域名称 |
| 登录与退出 | 登录<br>用户名<br>密码<br>退出登录 | Sign in<br>Username<br>Password<br>Sign out | 登录标题、按钮和凭据字段。退出按钮结束当前会话 |
| 分区 | 账户<br>用户组<br>API Key | Accounts<br>Groups<br>API keys | 按会话权限显示可用分区 |
| 搜索 | 搜索账户<br>搜索用户组<br>搜索 API Key | Search accounts<br>Search groups<br>Search API keys | 在当前分区筛选列表 |
| 创建入口 | 新建账户<br>新建用户组<br>新建 API Key | New account<br>New group<br>New API key | 打开对应的新建表单 |
| 空列表 | 无匹配账户<br>无匹配用户组<br>无匹配 API Key | No matching accounts<br>No matching groups<br>No matching API keys | 提示当前列表没有匹配项 |
| 账户列表与表单 | 名称<br>账户类型<br>用户<br>服务账号<br>已禁用<br>新密码（选填）<br>初始密码<br>无可选用户组<br>禁用账户 | Name<br>Account type<br>User<br>Service account<br>Disabled<br>New password (optional)<br>Initial password<br>No groups available<br>Disable account | 显示账户类型和状态，管理密码、组归属及账户状态 |
| 权限表单 | 权限<br>无可选权限 | Permissions<br>No permissions available | 选择用户组所授权限或 API Key 的权限范围 |
| API Key 所属身份 | 所属身份<br>`{name} · {kind}` | Owner<br>`{name} · {kind}` | 标识及选择绑定的账户 |
| API Key 列表与菜单 | 更多操作<br>`{name} · 更多操作`<br>已撤销<br>轮换<br>撤销 | More actions<br>`More actions for {name}`<br>Revoked<br>Rotate<br>Revoke | 操作菜单、读屏名称、状态和确认按钮 |
| 高影响操作确认 | 轮换后原密钥立即失效。<br>撤销后此密钥立即失效。 | Rotation immediately invalidates the current key.<br>Revocation immediately invalidates this key. | 确认前说明原密钥的状态变化 |
| 一次性密钥 | API Key 已生成<br>API Key<br>请立即保存，此处关闭后无法查看原密钥。<br>复制密钥<br>已复制<br>无法复制，请手动复制。<br>关闭 | API key generated<br>API key<br>Save this key now. It’s shown here only once.<br>Copy key<br>Copied<br>Copy failed. Copy the key manually.<br>Close | 展示密钥、标记密钥输入框并反馈复制结果 |
| 共有操作 | 返回<br>保存<br>创建<br>取消<br>重试 | Back<br>Save<br>Create<br>Cancel<br>Retry | 导航、提交和恢复载入 |
| 加载与授权状态 | 正在读取<br>暂无可管理的账户、用户组或 API Key。 | Loading<br>No access to manage accounts, groups or API keys. | 反馈载入和账号可处理的内容 |
| 登录与权限错误 | 用户名或密码错误。<br>登录已失效，请重新登录。<br>没有执行此操作的权限。 | Incorrect username or password.<br>Your session expired. Sign in again.<br>Permission denied. | 反馈凭据、会话或授权问题 |
| 表单与记录错误 | 请检查填写内容。<br>找不到该记录。<br>名称已存在或当前操作有冲突。 | Check the information you entered.<br>Record not found.<br>Name in use or conflict with current settings. | 反馈输入问题、记录缺失和操作冲突 |
| 请求与连接错误 | 操作过于频繁，请稍后重试。<br>操作失败，请重试。<br>无法连接，请重试。 | Too many requests. Try again shortly.<br>The request failed. Try again.<br>Unable to connect. Try again. | 反馈限流、请求错误及网络连接失败 |
