import { defaultSubscriptionMode, useSubscriptionCancellation } from './subscription-cancel.js'
import { ProviderMark } from './provider-mark.jsx'
import { providerBalanceKind, providerBrand, providerBrands, providerLinks } from './provider-brand.js'
import { modelGroups, modelMetadata, nextPricingChange, providerDescriptionKey, pricingReviewedAt } from './model-catalog.js'
import { deepseekTools } from './deepseek-catalog.js'
import { requestModelServices } from './browser.jsx'
import { createProxyManagementPage } from './gateway-management.jsx'
import { quotaReset, quotaResetTime } from './quota-reset.js'
import { usageDateRange, usageParts } from './usage-format.js'
import { createAccountAvatarLoader, isValidAccountAvatar } from './model-account-avatars.js'

export const gatewayMessages = {
  'zh-CN': {
    gatewayOverview: '网关概览', gatewayUpstreams: '上游服务', gatewayKeys: '访问密钥', gatewayUsage: '使用记录',
    navGroupInternal: '平台内部', navGroupExternal: '对外提供', gatewayScopes: '模型集合', gatewayAddScope: '新建模型集合',
    gatewayEditScope: '编辑模型集合', gatewayScopeModels: '集合模型', gatewayScopeUsers: '分配用户', gatewayScopeEmpty: '还没有模型集合',
    gatewayScopeGroups: '分配用户组', gatewayGroupsUnavailable: '无法读取用户组', gatewayGroupQuotas: '用户组额度',
    gatewayAddGroupQuota: '新增用户组额度', gatewayEditGroupQuota: '编辑用户组额度', gatewayNoGroupQuotas: '还没有用户组额度',
    gatewayGroup: '用户组', gatewaySelectGroup: '选择用户组', gatewayPriority: '优先级',
    gatewayServiceIdentity: '服务身份',
    gatewayQuotaInherit: '继承用户组', gatewayQuotaCustom: '自定义', gatewayQuotaUnconfigured: '额度未配置', gatewayQuotaMode: '额度模式',
    gatewayQuotaConflict: '额度策略冲突', gatewayQuotaUnavailable: '额度策略暂不可用',
    gatewayQuotaPeriodInUse: '已有用量或待结算请求，无法更改周期',
    gatewayGroupQuotaHint: '留空表示不限额。',
    gatewayRegisterLora: '登记 LoRA 版本', gatewayLoraRegistered: '已登记',
    gatewayGroupQuotaRemove: '删除用户组额度', gatewayGroupQuotaRemoveDetail: '删除后，该用户组不再提供额度策略。',
    gatewayPersonalKeys: '请在个人凭据中管理模型 Key', gatewayOpenPersonal: '前往个人凭据',
    gatewayScopeCount: '{count} 个模型', gatewayScopeUsersCount: '{count} 个用户', gatewayScopeMore: '加载更多',
    gatewayDeleteScope: '删除集合', gatewayDeleteScopeDetail: '删除后，用户将失去此集合提供的模型权限。',
    gatewayLegacyAuthorization: '原有授权', gatewayNoScopes: '未分配',
    gatewayLocal: '本机模型', gatewayLoading: '正在读取网关…', gatewayUnavailable: '暂时无法读取网关，请重试。',
    gatewayStale: '暂时无法连接，以下是上次读取的数据。', gatewayNotReady: '网关服务尚未就绪',
    gatewayNotReadyDetail: '当前宿主尚未提供网关所需的服务；配置和转发暂不可用，本机模型不受影响。',
    gatewayHelp: '使用帮助', gatewayHelpBack: '返回网关概览',
    gatewayHelpSetup: '连接前', gatewayHelpSetupText: '管理员先启用上游、配置模型并为用户开通模型服务。获准用户可在“访问密钥”创建自己的密钥；完整密钥只在创建时显示一次。',
    gatewayHelpAuth: '使用模型服务访问密钥作为 Bearer 凭据，不要使用上游服务商的密钥或“我的 → API Key”中的平台动作密钥。',
    gatewayHelpConnect: '调用模型', gatewayHelpBase: '将客户端的 Base URL 设置为下方地址，端口和域名以当前站点为准。',
    gatewayHelpClient: '在支持自定义地址的兼容客户端中，分别填写此地址、模型服务访问密钥和已授权的模型标识；字段名称因客户端而异。',
    gatewayHelpModels: '先查询当前密钥可见的模型；列表仅包含已启用并授权的普通网关模型，不表示每个模型都支持全部接口。',
    gatewayHelpModelsNote: 'PixAI 和 Fish Audio 网页套餐异步语音使用各自的模型列表接口，不在普通模型列表中。',
    gatewayHelpChat: '对支持聊天的模型，可发送如下请求；将模型标识替换为实际可用的值。',
    gatewayHelpInterfaces: '接口一览', gatewayHelpInterfaceNote: '下列路径相对于统一接口；能否调用取决于上游、模型、权限及额度。',
    gatewayHelpTextApi: '文本与向量', gatewayHelpImageApi: '图片', gatewayHelpVideoApi: '视频', gatewayHelpAudioApi: '语音与转写',
    gatewayHelpNativeApi: '其他协议', gatewayHelpNativeText: 'Anthropic Messages 也可使用 x-api-key；Gemini 使用同站点的 /v1/plugins/model-services/v1beta，并支持 x-goog-api-key。统一 /bridge 支持语音、文字识别及网页工具。',
    gatewayHelpAsync: 'PixAI 使用 POST /pixai/image/create、/pixai/frame-video/create 或 /pixai/reference-video/create 创建任务，再用 GET /pixai/tasks/{id} 查询。Fish 网页套餐语音使用 POST /audio/speech/tasks 创建、GET /audio/speech/tasks/{id} 查询，并从 /audio/speech/tasks/{id}/clips/{index} 下载片段。',
    gatewayHelpLimits: '额度与限制', gatewayHelpLimitsText: '用户和密钥都可能限制可用模型与额度。额度是平台的调用限制，不等于服务商账单或费用上限；实际可用性以服务商响应为准。',
    gatewayHelpErrors: '401 表示密钥无效；403 表示账号或模型权限不足；404 表示没有匹配的模型或任务；429 表示平台额度不足。',
    gatewayCopyEndpoint: '复制接口地址', gatewayCopied: '已复制', gatewayCopyFailed: '复制失败，请手动选择。',
    gatewayUpstreamCount: '已启用的上游', gatewayKeyCount: '已启用的密钥', gatewayRequestCount: '请求数',
    gatewayTotalTokens: '已用 Token', gatewayTokenDetail: '输入 {prompt} · 输出 {completion}',
    gatewayReserved: '待确认 Token', gatewayUncertain: '待确认请求', gatewayNumber: '{count} 个',
    gatewayAddUpstream: '添加上游', gatewayEditUpstream: '编辑上游', gatewayNoUpstreams: '还没有上游服务',
    gatewayNoUpstreamsDetail: '添加服务并指定要提供的模型。',
    gatewayLocalType: '本机模型服务', gatewayLocalProvider: '本机接口', gatewayLocalPort: '端口',
    gatewayLocalHint: '连接已在此设备上运行的模型服务。', gatewayLocalExisting: '已有本机服务，保存会更新其连接设置。',
    gatewayLocalConfigUnavailable: '暂时无法读取本机服务配置。', gatewayLocalConflict: '本机服务配置已更改，请重新打开后再试。',
    gatewayLocalDescription: '运行在此设备上的模型服务。', gatewayInventoryDescription: '已配置的模型服务。',
    gatewayLocalGateway: '通过网关提供模型', gatewayLocalGatewayHint: '仅所选接口和填写的模型可通过网关访问，请按本机服务实际支持情况选择。',
    gatewayLocalGatewayRequired: '请填写模型标识并选择至少一种接口。',
    gatewayLocalAvailableModels: '从本机清单选择',
    gatewaySourceNote: '支持 OpenAI 兼容、Anthropic、Gemini、Fish Audio、PixAI 和订阅服务。',
    gatewaySearchUpstreams: '搜索上游', gatewayNoMatches: '没有匹配的结果', gatewayName: '名称',
    gatewayBaseUrl: '接口地址', gatewayBaseUrlHint: '填写服务商提供的 API 基础地址；需要 /v1 时请一并填写。',
    gatewayCredential: '上游 API 密钥', gatewayCredentialHint: '仅用于连接上游；无需认证时可留空。',
    gatewayCredentialKeep: '留空则保留已有密钥。', gatewayClearCredential: '清除已有密钥',
    gatewayModels: '模型标识', gatewayModelsHint: '每行一个模型标识；只有列出的模型会参与路由。留空时不会提供模型。',
    gatewayEnabled: '启用', gatewayEnabledState: '已启用', gatewayDisabledState: '已停用',
    gatewayCredentialSet: '已配置凭据', gatewayCredentialNone: '无凭据', gatewayNoModels: '未配置模型',
    gatewayViewUpstream: '查看上游详情 · {name}', gatewayBackUpstreams: '返回上游列表', gatewayUpstreamDetail: '上游详情',
    gatewayServiceInfo: '服务信息', gatewayConfiguredModels: '已接入模型', gatewayDiscoverModels: '发现模型',
    gatewayUpstreamBalance: '上游余额', gatewayApiBalance: 'API 余额', gatewayWebCredits: '网页套餐额度',
    gatewayBalanceRead: '查看余额', gatewayBalanceRefresh: '刷新余额', gatewayBalanceLoading: '正在读取…',
    gatewayBalanceUnsupported: '通过当前密钥无法自动读取', gatewayBalanceUnavailable: '暂时无法读取', gatewayBalanceOpen: '前往服务商查看',
    gatewayPlanAllowance: '套餐额度', gatewayKeyAllowance: '密钥额度', gatewayAccountBalance: '账户余额',
    gatewayKeyUsage: '密钥用量', gatewayResetTime: '重置时间', gatewayPackageCredits: '套餐积分', gatewayExtraCredits: '额外积分',
    gatewayResetIn: '{time}后重置', gatewayResetReached: '重置时间已到', gatewayResetUnknown: '重置时间未知',
    providerHome: '官方网站', providerDocs: '接口文档', providerConsole: '管理页面', providerKeys: 'API 密钥', providerBilling: '账单与余额',
    gatewayUpdatedAt: '更新于 {time}', gatewayUsedPercent: '已用 {value}%', gatewayUnbounded: '不限额',
    gatewayAllowanceRolling: '5 小时', gatewayAllowanceWeekly: '每周', gatewayAllowanceMonthly: '每月',
    gatewayAllowanceWindow: '{window}：已用 {used}% · {reset} 重置', gatewayKeyRemaining: '密钥剩余额度：{value} 美元',
    gatewayFishPackageBalance: '套餐积分：{value}', gatewayFishExtraBalance: '额外积分：{value}', gatewayFishCycleEnd: '{value} 重置',
    gatewayKeyUnbounded: '密钥未设置额度上限', gatewayKeySpent: '密钥已用：{value} 美元',
    gatewayBalanceManagementRequired: '需要管理密钥', gatewayBalanceManagementInvalid: '管理密钥无权读取',
    gatewayBalanceManagementKey: '账单管理密钥', gatewayBalanceManagementHint: '用于读取 OpenRouter 账户余额；在 OpenRouter 创建管理密钥后填写。留空保留已有密钥。',
    gatewayBalanceUnauthorized: '凭据无权读取，请检查密钥或套餐', gatewayBalanceAmount: '{currency} {value}',
    gatewayGoPlanPricing: 'Go 10 美元/月 · Go Plus 40 美元/月',
    gatewayMissingCredential: '缺少 API 密钥', gatewayDiscoveryModels: '图片模型', gatewayDiscoveryLoras: 'LoRA', gatewayDiscoveryVideos: '视频模型',
    gatewayDiscoverySearch: '搜索模型或 LoRA', gatewayDiscoveryRun: '搜索', gatewayDiscoveryVersions: '查看版本',
    gatewayDiscoveryBack: '返回发现结果', gatewayDiscoveryAdd: '加入网关', gatewayDiscoveryAdded: '已接入',
    gatewayDiscoveryOnly: '仅可发现', gatewayDiscoveryUnsupported: '不能作为图片基础模型接入', gatewayDiscoveryEmpty: '没有发现匹配的模型',
    gatewayDiscoveryHint: '发现结果不代表已接入或保证有调用权限。添加后，用户和访问密钥仍受各自的模型权限限制。',
    gatewayPixaiAutoHint: '图片模型自动接入，调用权限仍由用户和密钥控制。',
    gatewayPixaiSyncRunning: '正在同步模型', gatewayPixaiSyncPartial: '部分结果已同步，可继续搜索更多模型',
    gatewayPixaiSyncError: '模型同步暂时失败，将自动重试',
    gatewayLoraHint: 'LoRA 作为图片生成请求的参数使用，不作为基础模型接入；受限账户和密钥还需获准使用所选版本。',
    gatewayVideoHint: '这里列出网关支持的图像参考视频模型；实际权限和费用以 PixAI 响应为准。',
    gatewayWebsiteOnly: '网站或 CLI 快照，当前网关未接入', gatewayConfiguredUnsupported: '已配置，但当前不可调用',
    gatewayFishVoiceHint: '生成模型与声音库分开，音色 ID 在请求中指定。',
    gatewayFishCreditZero: '查询到的 API 额度为零。网页订阅与 API 额度分开，付费模型以实际调用结果为准。',
    gatewayFishCreditPositive: 'API 账户有额度；模型是否可用仍以服务商响应为准。',
    gatewayFishCreditUnknown: '无法确认 API 额度；模型是否可用以服务商响应为准。',
    gatewayPricingFree: '免费', gatewayPricingPaid: '付费', gatewayPricingUnknown: '价格待确认', gatewayDeprecated: '即将退役',
    gatewayPrevious: '上一页', gatewayNext: '下一页', gatewayVersion: '版本', gatewayDiscoveryFailed: '无法读取模型目录，请检查连接和凭据。',
    gatewayLicenseLabel: '许可标识：{value}',
    gatewayBaseModelType: '基础类型：{value}',
    gatewayEdit: '编辑', gatewayMore: '更多操作', gatewayDeleteUpstream: '删除上游', gatewayDeleteKey: '撤销密钥',
    gatewayDeleteUpstreamDetail: '删除后，此上游将不再接收请求。', gatewayDeleteKeyDetail: '撤销后，使用此密钥的客户端将无法继续访问。',
    gatewayDelete: '删除', gatewayRevoke: '撤销', gatewayCancel: '取消', gatewaySave: '保存',
    gatewayCreateKey: '创建访问密钥', gatewayEditKey: '编辑访问密钥', gatewayNoKeys: '还没有访问密钥',
    gatewayNoKeysDetail: '为使用网关的人或应用创建独立密钥，并按需设置 Token 额度。',
    gatewayKeyNotice: '访问密钥可关联用户并继承其模型权限与额度。',
    gatewaySearchKeys: '搜索密钥', gatewayQuota: 'Token 额度', gatewayQuotaHint: '留空表示不限额；Token 额度不等于费用上限。',
    gatewayAccounting: '每次请求先根据输入大小和输出上限预留额度，完成后按上游返回的 Token 用量记账；缺少用量时保留预留额，需管理员对账。实际上报用量超过额度时会如实记账并停止后续请求。',
    gatewayUsed: '已用', gatewayUnlimited: '不限额', gatewayCreated: '创建时间', gatewayIssued: '访问密钥已创建',
    gatewayIssuedDetail: '请立即复制并妥善保存。关闭后将无法再次查看完整密钥。',
    gatewayCopyKey: '复制密钥', gatewayDone: '完成', gatewayQuotaSummary: '{used} / {quota} Token',
    gatewayNoUsage: '还没有请求记录', gatewayNoUsageDetail: '客户端通过网关调用后，请求记录会显示在这里。',
    gatewayTime: '时间', gatewayKey: '访问密钥', gatewayModel: '模型', gatewayResult: '结果',
    gatewayUsageProvider: '服务商', gatewayUsageFilters: '筛选记录', gatewayUsageStart: '开始日期', gatewayUsageEnd: '结束日期',
    gatewayUsageModel: '筛选模型', gatewayUsageAscending: '时间正序', gatewayUsageDescending: '时间倒序',
    gatewayUsageInvalidRange: '结束日期不能早于开始日期', gatewayUsageInvalidDate: '日期范围无效',
    gatewayInput: '输入 Token', gatewayOutput: '输出 Token', gatewayTotal: '总 Token',
    gatewayRequestSuccess: '成功', gatewayRequestFailed: '失败', gatewayRequestUncertain: '待对账', gatewayRequestPending: '处理中', gatewayRequestReconciled: '已对账',
    gatewayReconcile: '对账', gatewayReconcileDetail: '根据上游提供的实际用量填写。保存后释放预留额度并按填写的总用量记账。',
    gatewayInvalidUsage: '请输入非负整数，且总 Token 不小于输入与输出之和。',
    gatewayRefresh: '刷新', gatewayRetry: '重试', gatewayUnknown: '未知', gatewayNoPermission: '网关管理需要管理员会话。',
    gatewayWriteFailed: '操作未确认，请检查当前结果后再重试。',
    gatewayInvalidQuota: '额度必须是大于或等于 0 的整数。', gatewaySaving: '正在保存…',
    gatewayAccounts: '用户额度', gatewayAddAccount: '添加用户额度', gatewayEditAccount: '编辑用户额度',
    gatewayNoAccounts: '还没有用户额度', gatewayUser: '用户', gatewayUserId: '用户 ID', gatewaySelectUser: '选择用户',
    gatewayUnbound: '不关联用户',
    gatewayAllowedModels: '可用模型', gatewayAllModels: '允许全部已授权模型',
    gatewayAllowedModelsHint: '每行一个模型或工具标识，留空表示不允许任何模型或工具。',
    gatewayPeriod: '额度周期', gatewayMonthly: '每月', gatewayLifetime: '累计', gatewayTimeZone: '时区',
    gatewayImageQuota: '图片额度', gatewayVideoQuota: '视频秒数额度', gatewayAudioQuota: '音频请求额度',
    gatewayToolQuota: '工具请求额度', modelUsageTools: '{count} 次工具请求',
    gatewayNoAccount: '管理员尚未为你开通模型服务。',
    gatewayProvider: '服务类型', gatewayCompatible: 'OpenAI 兼容 API', gatewayAnthropic: 'Anthropic API',
    gatewayProxy: '外部订阅服务', gatewayGemini: 'Google Gemini API', gatewayFish: 'Fish Audio', gatewayPixai: 'PixAI', gatewayCapabilities: '服务能力',
    gatewayFishHint: 'Fish Audio 地址填写 https://api.fish.audio/v1；模型标识例如 s2.1-pro-free。',
    gatewayPixaiHint: 'PixAI 地址填写 https://api.pixai.art/v2；模型标识填写图片模型版本 ID 或视频模型 ID。',
    gatewayModelCapabilities: '模型能力', gatewayShowMoreModels: '显示更多模型', gatewayProviderModelId: '指定此服务商的模型标识',
    gatewayCapChat: '聊天', gatewayCapResponses: 'Responses', gatewayCapMessages: 'Messages',
    gatewayCapImages: '图片', gatewayCapVideos: '视频', gatewayCapAudio: '音频', gatewayCapEmbeddings: '向量', gatewayCapGemini: 'Gemini',
    gatewayManagementUrl: '管理接口地址', gatewayManagementKey: '管理密钥',
    gatewayManagedEnable: '恢复订阅服务', gatewayManagedPreparing: '正在准备订阅服务…',
    gatewayManagedDisable: '停用订阅服务', gatewayManagedDisableDetail: '停用后不再转发请求，已授权的订阅账号会保留。',
    gatewayManagedType: '订阅服务',
    gatewayManagedIntro: '连接订阅账号，通过统一接口使用可用模型。',
    gatewayManagedSetup: '添加后，在服务详情的“账号”中完成授权。',
    gatewayManagedExisting: '提交后恢复已有订阅服务，保留已授权账号与配置。',
    gatewayManagedRunning: '已有订阅服务；提交后将打开服务详情。',
    gatewayManagedFailed: '订阅服务暂不可用，请稍后重试。',
    gatewayManagedRecoveryRequired: '订阅服务需要检查上次的代理进程或配置，请联系管理员。',
    gatewaySubscription: '连接订阅', gatewaySubscriptionProvider: '订阅服务商', gatewayAuthorize: '前往授权',
    gatewayWaiting: '等待授权', gatewayAuthorized: '授权成功', gatewayAuthFailed: '授权失败',
    gatewayCallback: '回调地址', gatewaySubmitCallback: '提交回调', gatewayDeviceCode: '授权码',
    gatewayCallbackHint: '在授权窗口完成登录后，如未自动完成，请粘贴回调地址。',
    fishMcpConnect: '连接 Fish Audio', fishMcpReconnect: '重新授权', fishMcpDisconnect: '断开连接',
    fishMcpDisconnectDetail: '只移除本机授权，Fish Audio 端授权需在其网站撤销；模型分配和权限会保留。',
    fishMcpInfo: '使用网页套餐积分，授权范围以 Fish Audio 页面为准。',
    fishMcpMode: '授权方式', fishMcpAutomatic: '自动返回', fishMcpManual: '手动粘贴回调地址',
    fishMcpManualHint: '授权完成后，复制浏览器地址栏的回调地址；即使页面无法打开也可以复制。',
    fishMcpOpen: '打开 Fish Audio 授权', fishMcpConnected: '已连接', fishMcpExpired: '授权已失效',
    providerDescriptionOpenAI: 'OpenAI 是从事人工智能研究与应用的公司。',
    providerDescriptionAnthropic: 'Anthropic 是专注人工智能安全与研究的公司。',
    providerDescriptionGemini: 'Google 是从事互联网产品与人工智能研究的科技公司。',
    providerDescriptionFishWeb: 'Fish Audio 是专注人工智能语音技术的公司。',
    providerDescriptionFishApi: 'Fish Audio 是专注人工智能语音技术的公司。',
    providerDescriptionPixai: 'PixAI 是面向动漫与插画创作者的 AI 创作平台。',
    providerDescriptionDeepSeek: 'DeepSeek 提供推理、编程及多模态模型的 API 服务。',
    providerDescriptionOpenCode: 'OpenCode 提供模型 API 和面向编程与智能体任务的订阅服务。',
    providerDescriptionOpenRouter: 'OpenRouter 通过统一 API 提供多个模型服务商的模型。',
    providerDescriptionProxy: '通过授权的订阅账号接入模型服务。',
    providerDescriptionCustom: '自定义上游，未识别具体服务商。',
    modelCategoryText: '文本', modelCategoryImage: '图片', modelCategoryVideo: '视频',
    modelCategorySpeech: '语音合成', modelCategoryTranscription: '语音转写', modelCategoryAudio: '音频',
    modelCategoryEmbedding: '向量', modelCategoryUnclassified: '未分类',
    modelFilterAll: '全部模型', modelFilterLabel: '筛选模型类型',
    modelSearch: '搜索模型',
    modelCategoryCount: '{type} {count}', modelCategoryHint: '按接入配置统计；一个模型可能属于多个类型。',
    modelTab: '模型', modelLogsTab: '调用日志', modelNameColumn: '模型名称', modelDescriptionColumn: '介绍',
    modelPriceColumn: '收费标准', modelReleaseColumn: '发布时间', modelReleaseHint: '首次发布；点击查看官方公告',
    modelDescriptionUnknown: '介绍暂不可用', modelPriceUnknown: '价格待确认',
    modelNotListed: '官方目录暂未列出此标识，请确认是否仍可用。',
    modelSnapshotDescription: '支持{input}输入、{output}输出；上下文 {context} Token。',
    modelSnapshotNoContext: '支持{input}输入、{output}输出。', modelModalityFile: '文件',
    modelSnapshotFocus: '资料涉及：{focus}。', modelFocusCoding: '编程', modelFocusReasoning: '推理', modelFocusAgents: '智能体',
    modelFocusMultilingual: '多语言', modelFocusVision: '视觉理解', modelFocusImage: '图像生成', modelFocusSpeech: '语音合成',
    modelFocusTranscription: '语音转写', modelFocusEmbedding: '向量检索', modelFocusRoleplay: '创意写作', modelFocusMath: '数学',
    modelDescriptionVision: '支持文本与图片输入、文本输出。', modelDescriptionReasoning: '支持推理的文本与图片输入模型。',
    modelDescriptionImage: '根据文本或图片生成和编辑图像。', modelDescriptionEmbedding: '将文本转换为向量，用于搜索和相关性计算。',
    modelDescriptionSpeech: '将文字转换为语音。', modelDescriptionTranscription: '将语音转换为文字。',
    modelDescriptionFishWeb: '通过 Fish Audio 网页套餐生成语音。',
    modelDescriptionPixaiImage: 'PixAI 图片生成模型版本。', modelDescriptionPixaiVideo: 'PixAI 图片参考视频生成模型。',
    modelFeature4oMini: '快速、低成本的小型模型。', modelFeature4o: '快速、灵活的通用 GPT 模型。',
    modelFeature41Mini: '轻量版 GPT-4.1，拥有长上下文。', modelFeature41: '具备长上下文的 GPT-4.1 模型。',
    modelFeature5Mini: '注重速度与成本的 GPT-5 版本。', modelFeature5Nano: '低延迟、低成本的 GPT-5 版本。',
    modelFeatureImageMini: 'GPT Image 1 的低成本版本。', modelFeatureImage15: '侧重提示词与指令遵循。',
    modelFeatureImage2: '高保真、支持灵活尺寸的图像模型。',
    modelFeatureEmbeddingSmall: '第三代轻量向量模型。', modelFeatureEmbeddingLarge: '第三代向量模型，覆盖多语言任务。',
    modelFeatureTtsSpeed: '针对低延迟优化的语音模型。', modelFeatureTtsQuality: '侧重语音质量的模型。',
    modelFeatureTtsMini: '基于 GPT-4o mini 的语音模型。', modelFeatureWhisper: '面向多语言的通用语音识别模型。',
    modelFeatureTranscribe: '相较原版 Whisper 改进识别准确率。',
    modelFeatureFish21: '侧重低延迟和多语言语音。', modelFeatureFishDrama: '侧重情绪表达与自然语言指导。',
    modelPriceText: '文本：输入 {input} / 输出 {output} 美元 / 百万 Token',
    modelPriceTextInput: '文本输入 {input} 美元 / 百万 Token', modelPriceTextOutput: '文本输出 {output} 美元 / 百万 Token',
    modelPriceAudioOutput: '音频输出 {output} 美元 / 百万 Token', modelPriceImageInput: '图像输入 {input} 美元 / 百万 Token',
    modelPriceImageOutput: '图像输出 {output} 美元 / 百万 Token',
    modelPricePromotion: '促销价 {value} 美元 / 百万 UTF-8 字节（至 2026-11-30 太平洋时间）',
    modelPriceStandard: '标准价 {standard} 美元 / 百万 UTF-8 字节',
    modelPriceInput: '输入 {input} 美元 / 百万 Token', modelPriceCharacters: '{value} 美元 / 百万字符',
    modelPriceAudioTokens: '文本输入 {input} / 音频输出 {output} 美元 / 百万 Token',
    modelPriceMinutes: '{value} 美元 / 分钟', modelPriceEstimatedMinutes: '约 {value} 美元 / 分钟，按 Token 计费',
    modelPriceImage: '文本输入 {text} / 图像输入 {input} / 图像输出 {output} 美元 / 百万 Token',
    modelPriceImageVariable: '按文本与图像 Token 计费，详见官网。',
    modelPriceFishWeb: '网页套餐：1 积分 / UTF-8 字节；其他团队的专业克隆音色可能翻倍。',
    modelPriceFishMediaDefault: '默认 {value} 积分',
    modelPriceFishFree: 'API 限时免费至 2026-11-30，具体时间以官方为准；受公平使用限制。',
    modelPriceFishApi: '{value} 美元 / 百万 UTF-8 字节',
    modelPriceFishPromo: '促销价 {value} 美元 / 百万 UTF-8 字节至 2026-11-30（太平洋时间）；标准价 {standard} 美元。',
    modelPricePixai: '使用积分，费用取决于模型和生成参数。', modelPriceProxy: '费用取决于订阅或上游服务。',
    modelPriceSource: '官方来源', modelPriceReviewed: '官网价格于 {date} 核对；实际费用以服务商账单为准。',
    modelPriceDeepseekOff: '非高峰：输入 {input} / 输出 {output} 美元 / 百万 Token',
    modelPriceDeepseekPeak: '高峰：输入 {input} / 输出 {output} 美元 / 百万 Token',
    modelPriceDeepseekCache: '缓存命中：{off}–{peak} 美元 / 百万 Token',
    modelPriceGo: '套餐额度计量：输入 {input} / 输出 {output} 美元 / 百万 Token',
    modelPriceGoNote: '长上下文或高峰可能不同；超出套餐可能使用余额。',
    modelPriceRouterNote: '其他模态、缓存和路由费用以官方为准。',
    modelPriceRouterInput: '输入 {input} 美元 / 百万 Token', modelPriceRouterOutput: '输出 {output} 美元 / 百万 Token',
    deepseekToolsTab: '工具', deepseekToolId: '工具标识', deepseekToolEndpoint: '调用接口',
    deepseekGeneralEndpoint: '通用', deepseekNativeEndpoint: '原生', deepseekCapability: '通用能力',
    deepseekSearch: '网页搜索', deepseekSearchDetail: '搜索网页并返回结构化结果。',
    deepseekFetch: '网页读取', deepseekFetchDetail: '读取网页并返回 Markdown 内容。',
    deepseekOcr: '文字识别', deepseekOcrDetail: '按页识别图片、PDF、Word 或 PowerPoint 中的文字。',
    deepseekAsr: '语音转写', deepseekAsrDetail: '将 WAV 或 Ogg Opus 音频转写为文字。',
    deepseekTts: '语音合成', deepseekTtsDetail: '将文字转成 WAV 或 PCM 语音。',
    deepseekSearchPrice: '0.75 美元 / 千次有结果的请求', deepseekOcrPrice: '0.225 美元 / 千页',
    deepseekAsrPrice: '限时优惠 0.058 美元 / 小时', deepseekTtsPrice: '限时优惠 0.225 美元 / 万计费字符；中文字符计 2',
    modelLogsEmpty: '暂无可关联此上游的调用记录', modelLogsLegacy: '较早记录可能没有上游信息。',
    modelLogsUsage: '用量', modelUsageTokens: '{count} Token', modelUsageImages: '{count} 张图片',
    modelUsageVideo: '{count} 秒视频', modelUsageAudio: '{count} 次音频',
    modelStatusLabel: '{name}，{status}', modelAuthorization: '授权状态',
    gatewayDiscardTitle: '退出编辑？', gatewayDiscardDetail: '当前表单有尚未保存的修改。',
    gatewaySaveAndLeave: '保存并退出', gatewayResetForm: '重置表单', gatewayResetTitle: '重置当前表单？',
    gatewayResetDetail: '将恢复为打开表单时的值，已保存的数据不会改变。', gatewayResetConfirm: '重置',
    gatewayFieldHelp: '{field}说明', gatewayShowSavedCredential: '查看已保存的上游 API 密钥', gatewayHideSavedCredential: '隐藏已保存的上游 API 密钥',
    gatewaySavedCredential: '已保存的上游 API 密钥', gatewayRevealFailed: '无法读取已保存的密钥。', gatewayUndoClear: '撤销清除',
    gatewayDiscard: '放弃更改', gatewayStay: '继续编辑', gatewayBackDetail: '返回上游详情',
    gatewayAccountDetail: '用户额度详情', gatewayBackAccounts: '返回用户额度列表', gatewayBackAccountDetail: '返回用户额度详情',
    gatewayViewAccount: '查看用户额度 · {name}', gatewayBackKeys: '返回访问密钥列表',
  },
  en: {
    gatewayOverview: 'Gateway overview', gatewayUpstreams: 'Upstreams', gatewayKeys: 'Access keys', gatewayUsage: 'Usage',
    navGroupInternal: 'Platform', navGroupExternal: 'Access', gatewayScopes: 'Model collections', gatewayAddScope: 'New model collection',
    gatewayEditScope: 'Edit model collection', gatewayScopeModels: 'Collection models', gatewayScopeUsers: 'Assigned users', gatewayScopeEmpty: 'No model collections yet',
    gatewayScopeGroups: 'Assigned groups', gatewayGroupsUnavailable: 'Could not load groups', gatewayGroupQuotas: 'Group quotas',
    gatewayAddGroupQuota: 'New group quota', gatewayEditGroupQuota: 'Edit group quota', gatewayNoGroupQuotas: 'No group quotas yet',
    gatewayGroup: 'Group', gatewaySelectGroup: 'Select group', gatewayPriority: 'Priority',
    gatewayServiceIdentity: 'Service identity',
    gatewayQuotaInherit: 'Inherit from groups', gatewayQuotaCustom: 'Custom', gatewayQuotaUnconfigured: 'Quota not configured', gatewayQuotaMode: 'Quota mode',
    gatewayQuotaConflict: 'Quota policy conflict', gatewayQuotaUnavailable: 'Quota policy unavailable',
    gatewayQuotaPeriodInUse: 'Cannot change the period while usage or unsettled requests exist',
    gatewayGroupQuotaHint: 'Leave blank for no limit.',
    gatewayRegisterLora: 'Register LoRA version', gatewayLoraRegistered: 'Registered',
    gatewayGroupQuotaRemove: 'Delete group quota', gatewayGroupQuotaRemoveDetail: 'This group will no longer provide a quota policy.',
    gatewayPersonalKeys: 'Manage model keys in personal credentials', gatewayOpenPersonal: 'Open personal credentials',
    gatewayScopeCount: '{count} models', gatewayScopeUsersCount: '{count} users', gatewayScopeMore: 'Load more',
    gatewayDeleteScope: 'Delete collection', gatewayDeleteScopeDetail: 'Users will lose model access granted by this collection.',
    gatewayLegacyAuthorization: 'Existing access', gatewayNoScopes: 'Not assigned',
    gatewayLocal: 'Local models', gatewayLoading: 'Loading gateway…', gatewayUnavailable: 'Could not load the gateway. Try again.',
    gatewayStale: 'Connection unavailable. Showing the last reading.', gatewayNotReady: 'Gateway unavailable',
    gatewayNotReadyDetail: 'The host services required for configuration and forwarding are not ready. Local models are unaffected.',
    gatewayHelp: 'Usage guide', gatewayHelpBack: 'Back to gateway overview',
    gatewayHelpSetup: 'Before connecting', gatewayHelpSetupText: 'An administrator enables an upstream, configures models and enables model services for the user. An authorized user can create a key under Access keys; the full key is shown only once.',
    gatewayHelpAuth: 'Use the model-services access key as the Bearer credential, not an upstream provider key or the platform action key under My → API Key.',
    gatewayHelpConnect: 'Call a model', gatewayHelpBase: 'Set your client Base URL to the address below. Its host and port follow the current site.',
    gatewayHelpClient: 'In a compatible client that supports a custom address, enter this address, a model-services access key and an authorized model ID. Field names vary by client.',
    gatewayHelpModels: 'First list models visible to the key. This includes enabled, authorized standard gateway models; inclusion does not imply support for every API.',
    gatewayHelpModelsNote: 'PixAI and Fish Audio website-plan asynchronous speech use separate model-list endpoints and are excluded from the standard list.',
    gatewayHelpChat: 'For a model that supports chat, send a request like this with an available model ID.',
    gatewayHelpInterfaces: 'API endpoints', gatewayHelpInterfaceNote: 'Paths are relative to the gateway endpoint. Availability depends on the upstream, model, permissions and quotas.',
    gatewayHelpTextApi: 'Text and embeddings', gatewayHelpImageApi: 'Images', gatewayHelpVideoApi: 'Video', gatewayHelpAudioApi: 'Speech and transcription',
    gatewayHelpNativeApi: 'Other protocols', gatewayHelpNativeText: 'Anthropic Messages also accepts x-api-key. Gemini uses /v1/plugins/model-services/v1beta on this site and accepts x-goog-api-key. The unified /bridge supports speech, text recognition, and web tools.',
    gatewayHelpAsync: 'Create PixAI tasks with POST /pixai/image/create, /pixai/frame-video/create or /pixai/reference-video/create, then check GET /pixai/tasks/{id}. Create Fish website-plan speech with POST /audio/speech/tasks, check GET /audio/speech/tasks/{id}, and download each clip from /audio/speech/tasks/{id}/clips/{index}.',
    gatewayHelpLimits: 'Quotas and limits', gatewayHelpLimitsText: 'Users and keys can each restrict models and quotas. Platform quotas are not provider bills or spending limits; actual availability depends on the provider.',
    gatewayHelpErrors: '401 means an invalid key; 403 means the account or model is not permitted; 404 means no matching model or task; 429 means a platform quota was exceeded.',
    gatewayCopyEndpoint: 'Copy endpoint', gatewayCopied: 'Copied', gatewayCopyFailed: 'Could not copy. Select it manually.',
    gatewayUpstreamCount: 'Enabled upstreams', gatewayKeyCount: 'Enabled keys', gatewayRequestCount: 'Requests',
    gatewayTotalTokens: 'Tokens used', gatewayTokenDetail: 'Input {prompt} · Output {completion}',
    gatewayReserved: 'Tokens awaiting reconciliation', gatewayUncertain: 'Requests awaiting reconciliation', gatewayNumber: '{count}',
    gatewayAddUpstream: 'Add upstream', gatewayEditUpstream: 'Edit upstream', gatewayNoUpstreams: 'No upstreams yet',
    gatewayNoUpstreamsDetail: 'Add a service and specify the models it provides.',
    gatewayLocalType: 'Local model service', gatewayLocalProvider: 'Local interface', gatewayLocalPort: 'Port',
    gatewayLocalHint: 'Connect to a model service already running on this device.', gatewayLocalExisting: 'A local service already exists. Saving updates its connection settings.',
    gatewayLocalConfigUnavailable: 'Could not load local service settings.', gatewayLocalConflict: 'Local service settings changed. Reopen the form and try again.',
    gatewayLocalDescription: 'A model service running on this device.', gatewayInventoryDescription: 'A configured model service.',
    gatewayLocalGateway: 'Expose models through the gateway', gatewayLocalGatewayHint: 'Only selected interfaces and listed models are available through the gateway. Choose interfaces supported by the local service.',
    gatewayLocalGatewayRequired: 'Enter model IDs and select at least one interface.',
    gatewayLocalAvailableModels: 'Select from local models',
    gatewaySourceNote: 'Supports OpenAI-compatible, Anthropic, Gemini, Fish Audio, PixAI and subscription services.',
    gatewaySearchUpstreams: 'Search upstreams', gatewayNoMatches: 'No matching results', gatewayName: 'Name',
    gatewayBaseUrl: 'API base URL', gatewayBaseUrlHint: 'Enter the provider’s API base address, including /v1 when required.',
    gatewayCredential: 'Upstream API key', gatewayCredentialHint: 'Used only for the upstream. Leave blank if authentication is not required.',
    gatewayCredentialKeep: 'Leave blank to keep the existing key.', gatewayClearCredential: 'Clear the existing key',
    gatewayModels: 'Model IDs', gatewayModelsHint: 'One model ID per line; only listed models are routed. An empty list exposes no models.',
    gatewayEnabled: 'Enabled', gatewayEnabledState: 'Enabled', gatewayDisabledState: 'Disabled',
    gatewayCredentialSet: 'Credential configured', gatewayCredentialNone: 'No credential', gatewayNoModels: 'No models configured',
    gatewayViewUpstream: 'View upstream details · {name}', gatewayBackUpstreams: 'Back to upstreams', gatewayUpstreamDetail: 'Upstream details',
    gatewayServiceInfo: 'Service information', gatewayConfiguredModels: 'Gateway models', gatewayDiscoverModels: 'Discover models',
    gatewayUpstreamBalance: 'Upstream balance', gatewayApiBalance: 'API balance', gatewayWebCredits: 'Website plan credits',
    gatewayBalanceRead: 'View balance', gatewayBalanceRefresh: 'Refresh balance', gatewayBalanceLoading: 'Loading…',
    gatewayBalanceUnsupported: 'Cannot read automatically with this key', gatewayBalanceUnavailable: 'Temporarily unavailable', gatewayBalanceOpen: 'View at provider',
    gatewayPlanAllowance: 'Plan allowance', gatewayKeyAllowance: 'Key allowance', gatewayAccountBalance: 'Account balance',
    gatewayKeyUsage: 'Key usage', gatewayResetTime: 'Reset time', gatewayPackageCredits: 'Plan credits', gatewayExtraCredits: 'Extra credits',
    gatewayResetIn: 'Resets in {time}', gatewayResetReached: 'Reset time reached', gatewayResetUnknown: 'Reset time unavailable',
    providerHome: 'Official website', providerDocs: 'API documentation', providerConsole: 'Console', providerKeys: 'API keys', providerBilling: 'Billing and balance',
    gatewayUpdatedAt: 'Updated {time}', gatewayUsedPercent: '{value}% used', gatewayUnbounded: 'Unlimited',
    gatewayAllowanceRolling: '5 hours', gatewayAllowanceWeekly: 'Weekly', gatewayAllowanceMonthly: 'Monthly',
    gatewayAllowanceWindow: '{window}: {used}% used · resets {reset}', gatewayKeyRemaining: 'Key remaining: ${value}',
    gatewayFishPackageBalance: 'Plan credits: {value}', gatewayFishExtraBalance: 'Extra credits: {value}', gatewayFishCycleEnd: 'Resets {value}',
    gatewayKeyUnbounded: 'No spending limit on this key', gatewayKeySpent: 'Key usage: ${value}',
    gatewayBalanceManagementRequired: 'Management key required', gatewayBalanceManagementInvalid: 'Management key cannot read balance',
    gatewayBalanceManagementKey: 'Billing management key', gatewayBalanceManagementHint: 'Create an OpenRouter management key to read account balance. Leave blank to keep the saved key.',
    gatewayBalanceUnauthorized: 'Credential cannot read this information; check the key or plan', gatewayBalanceAmount: '{currency} {value}',
    gatewayGoPlanPricing: 'Go $10/month · Go Plus $40/month',
    gatewayMissingCredential: 'API key required', gatewayDiscoveryModels: 'Image models', gatewayDiscoveryLoras: 'LoRA', gatewayDiscoveryVideos: 'Video models',
    gatewayDiscoverySearch: 'Search models or LoRAs', gatewayDiscoveryRun: 'Search', gatewayDiscoveryVersions: 'View versions',
    gatewayDiscoveryBack: 'Back to results', gatewayDiscoveryAdd: 'Add to gateway', gatewayDiscoveryAdded: 'Added',
    gatewayDiscoveryOnly: 'Discoverable', gatewayDiscoveryUnsupported: 'Not supported as an image base model', gatewayDiscoveryEmpty: 'No matching models found',
    gatewayDiscoveryHint: 'Discovery does not enable a model or guarantee access. User and access-key model permissions still apply.',
    gatewayPixaiAutoHint: 'Image models are added automatically; user and key permissions still apply.',
    gatewayPixaiSyncRunning: 'Syncing models', gatewayPixaiSyncPartial: 'Some results are synced; search for more models',
    gatewayPixaiSyncError: 'Model sync failed temporarily and will retry',
    gatewayLoraHint: 'LoRAs are image request parameters, not base models. Restricted users and keys must also allow the selected version.',
    gatewayVideoHint: 'These are the image-reference video models supported by the gateway; PixAI determines access and charges.',
    gatewayWebsiteOnly: 'Website or CLI snapshot; not supported by this gateway', gatewayConfiguredUnsupported: 'Configured, but not callable',
    gatewayFishVoiceHint: 'Speech models and the voice library are separate; specify a voice ID in the request.',
    gatewayFishCreditZero: 'The reported API credit is zero. Website subscriptions and API credit are separate; actual access depends on the provider response.',
    gatewayFishCreditPositive: 'The API account has credit; model access is determined by the provider.',
    gatewayFishCreditUnknown: 'API credit could not be confirmed; model access is determined by the provider.',
    gatewayPricingFree: 'Free', gatewayPricingPaid: 'Paid', gatewayPricingUnknown: 'Pricing unknown', gatewayDeprecated: 'Deprecated',
    gatewayPrevious: 'Previous', gatewayNext: 'Next', gatewayVersion: 'Version', gatewayDiscoveryFailed: 'Could not load the model catalog. Check the connection and credentials.',
    gatewayLicenseLabel: 'License: {value}',
    gatewayBaseModelType: 'Base type: {value}',
    gatewayEdit: 'Edit', gatewayMore: 'More actions', gatewayDeleteUpstream: 'Delete upstream', gatewayDeleteKey: 'Revoke key',
    gatewayDeleteUpstreamDetail: 'This upstream will no longer receive requests.', gatewayDeleteKeyDetail: 'Clients using this key will no longer be able to connect.',
    gatewayDelete: 'Delete', gatewayRevoke: 'Revoke', gatewayCancel: 'Cancel', gatewaySave: 'Save',
    gatewayCreateKey: 'Create access key', gatewayEditKey: 'Edit access key', gatewayNoKeys: 'No access keys yet',
    gatewayNoKeysDetail: 'Create a separate key for each person or application and set a token quota if needed.',
    gatewayKeyNotice: 'Access keys can be linked to a user and inherit their model access and quotas.',
    gatewaySearchKeys: 'Search keys', gatewayQuota: 'Token quota', gatewayQuotaHint: 'Leave blank for no limit; token quotas are not spending caps.',
    gatewayAccounting: 'Each request reserves quota based on input size and output limit, then records upstream token usage. Missing usage is held for reconciliation. If actual usage exceeds the quota, it is recorded and later requests are stopped.',
    gatewayUsed: 'Used', gatewayUnlimited: 'Unlimited', gatewayCreated: 'Created', gatewayIssued: 'Access key created',
    gatewayIssuedDetail: 'Copy and save this key now. It cannot be shown again after this dialog closes.',
    gatewayCopyKey: 'Copy key', gatewayDone: 'Done', gatewayQuotaSummary: '{used} / {quota} tokens',
    gatewayNoUsage: 'No requests yet', gatewayNoUsageDetail: 'Requests made through the gateway will appear here.',
    gatewayTime: 'Time', gatewayKey: 'Access key', gatewayModel: 'Model', gatewayResult: 'Result',
    gatewayUsageProvider: 'Provider', gatewayUsageFilters: 'Filter records', gatewayUsageStart: 'Start date', gatewayUsageEnd: 'End date',
    gatewayUsageModel: 'Filter models', gatewayUsageAscending: 'Time ascending', gatewayUsageDescending: 'Time descending',
    gatewayUsageInvalidRange: 'End date must not be before start date', gatewayUsageInvalidDate: 'Invalid date range',
    gatewayInput: 'Input tokens', gatewayOutput: 'Output tokens', gatewayTotal: 'Total tokens',
    gatewayRequestSuccess: 'Succeeded', gatewayRequestFailed: 'Failed', gatewayRequestUncertain: 'Needs reconciliation', gatewayRequestPending: 'In progress', gatewayRequestReconciled: 'Reconciled',
    gatewayReconcile: 'Reconcile', gatewayReconcileDetail: 'Enter the actual usage reported by the upstream. Saving releases the reservation and records the total usage.',
    gatewayInvalidUsage: 'Enter non-negative integers; total tokens must be at least the input plus output.',
    gatewayRefresh: 'Refresh', gatewayRetry: 'Retry', gatewayUnknown: 'Unknown', gatewayNoPermission: 'An administrator session is required to manage the gateway.',
    gatewayWriteFailed: 'The result is unconfirmed. Check the current state before retrying.',
    gatewayInvalidQuota: 'Quota must be an integer greater than or equal to 0.', gatewaySaving: 'Saving…',
    gatewayAccounts: 'User quotas', gatewayAddAccount: 'Add user quota', gatewayEditAccount: 'Edit user quota',
    gatewayNoAccounts: 'No user quotas yet', gatewayUser: 'User', gatewayUserId: 'User ID', gatewaySelectUser: 'Select a user',
    gatewayUnbound: 'Not linked to a user',
    gatewayAllowedModels: 'Available models', gatewayAllModels: 'Allow all authorized models',
    gatewayAllowedModelsHint: 'One model or tool ID per line; an empty list permits neither.',
    gatewayPeriod: 'Quota period', gatewayMonthly: 'Monthly', gatewayLifetime: 'Lifetime', gatewayTimeZone: 'Time zone',
    gatewayImageQuota: 'Image quota', gatewayVideoQuota: 'Video seconds quota', gatewayAudioQuota: 'Audio request quota',
    gatewayToolQuota: 'Tool request quota', modelUsageTools: '{count} tool requests',
    gatewayNoAccount: 'An administrator has not enabled model access for you.',
    gatewayProvider: 'Service type', gatewayCompatible: 'OpenAI-compatible API', gatewayAnthropic: 'Anthropic API',
    gatewayProxy: 'External subscription service', gatewayGemini: 'Google Gemini API', gatewayFish: 'Fish Audio', gatewayPixai: 'PixAI', gatewayCapabilities: 'Capabilities',
    gatewayFishHint: 'Use https://api.fish.audio/v1 for Fish Audio; a model ID is s2.1-pro-free.',
    gatewayPixaiHint: 'Use https://api.pixai.art/v2 for PixAI; enter an image model version ID or a video model ID.',
    gatewayModelCapabilities: 'Model capabilities', gatewayShowMoreModels: 'Show more models', gatewayProviderModelId: 'Model ID for this provider',
    gatewayCapChat: 'Chat', gatewayCapResponses: 'Responses', gatewayCapMessages: 'Messages',
    gatewayCapImages: 'Images', gatewayCapVideos: 'Video', gatewayCapAudio: 'Audio', gatewayCapEmbeddings: 'Embeddings', gatewayCapGemini: 'Gemini',
    gatewayManagementUrl: 'Management URL', gatewayManagementKey: 'Management key',
    gatewayManagedEnable: 'Restore subscription service', gatewayManagedPreparing: 'Preparing subscription service…',
    gatewayManagedDisable: 'Disable subscription service', gatewayManagedDisableDetail: 'Requests will stop; authorized subscription accounts will be kept.',
    gatewayManagedType: 'Subscription service',
    gatewayManagedIntro: 'Connect subscription accounts and use available models through one API.',
    gatewayManagedSetup: 'After adding the service, authorize an account under Accounts in its details.',
    gatewayManagedExisting: 'Submitting restores the existing service and keeps its accounts and configuration.',
    gatewayManagedRunning: 'A subscription service already exists. Submitting opens its details.',
    gatewayManagedFailed: 'The subscription service is unavailable. Try again later.',
    gatewayManagedRecoveryRequired: 'The previous proxy process or configuration needs inspection. Contact an administrator.',
    gatewaySubscription: 'Connect subscription', gatewaySubscriptionProvider: 'Subscription provider', gatewayAuthorize: 'Open authorization',
    gatewayWaiting: 'Waiting for authorization', gatewayAuthorized: 'Authorized', gatewayAuthFailed: 'Authorization failed',
    gatewayCallback: 'Callback URL', gatewaySubmitCallback: 'Submit callback', gatewayDeviceCode: 'Authorization code',
    gatewayCallbackHint: 'Complete sign-in in the authorization window; if it does not finish automatically, paste the callback URL.',
    fishMcpConnect: 'Connect Fish Audio', fishMcpReconnect: 'Authorize again', fishMcpDisconnect: 'Disconnect',
    fishMcpDisconnectDetail: 'This removes the local authorization only. Revoke access on Fish Audio separately. Model assignments and permissions are retained.',
    fishMcpInfo: 'Uses website plan credits. Review the requested permissions on Fish Audio.',
    fishMcpMode: 'Authorization method', fishMcpAutomatic: 'Return automatically', fishMcpManual: 'Paste callback URL',
    fishMcpManualHint: 'After authorization, copy the callback URL from the address bar, even if the page cannot open.',
    fishMcpOpen: 'Open Fish Audio authorization', fishMcpConnected: 'Connected', fishMcpExpired: 'Authorization expired',
    providerDescriptionOpenAI: 'OpenAI is an AI research and deployment company.',
    providerDescriptionAnthropic: 'Anthropic is an AI safety and research company.',
    providerDescriptionGemini: 'Google is a technology company working on internet products and AI research.',
    providerDescriptionFishWeb: 'Fish Audio is a company focused on AI voice technology.',
    providerDescriptionFishApi: 'Fish Audio is a company focused on AI voice technology.',
    providerDescriptionPixai: 'PixAI is an AI creative platform for anime and illustration artists.',
    providerDescriptionDeepSeek: 'DeepSeek provides APIs for reasoning, coding, and multimodal models.',
    providerDescriptionOpenCode: 'OpenCode provides model APIs and subscriptions for coding and agent tasks.',
    providerDescriptionOpenRouter: 'OpenRouter provides models from multiple providers through one API.',
    providerDescriptionProxy: 'Connect model services through authorized subscription accounts.',
    providerDescriptionCustom: 'Custom upstream; the provider is not identified.',
    modelCategoryText: 'Text', modelCategoryImage: 'Images', modelCategoryVideo: 'Video',
    modelCategorySpeech: 'Speech', modelCategoryTranscription: 'Transcription', modelCategoryAudio: 'Audio',
    modelCategoryEmbedding: 'Embeddings', modelCategoryUnclassified: 'Unclassified',
    modelFilterAll: 'All models', modelFilterLabel: 'Filter model types',
    modelSearch: 'Search models',
    modelCategoryCount: '{type} {count}', modelCategoryHint: 'Counts follow model configuration; one model may belong to multiple types.',
    modelTab: 'Models', modelLogsTab: 'Call logs', modelNameColumn: 'Model', modelDescriptionColumn: 'Description',
    modelPriceColumn: 'Pricing', modelReleaseColumn: 'Release date', modelReleaseHint: 'First public release; open the official announcement',
    modelDescriptionUnknown: 'Description unavailable', modelPriceUnknown: 'Pricing unverified',
    modelNotListed: 'This ID is absent from the official catalog snapshot; check whether it is still available.',
    modelSnapshotDescription: 'Accepts {input}; outputs {output}; {context} token context.',
    modelSnapshotNoContext: 'Accepts {input}; outputs {output}.', modelModalityFile: 'files',
    modelSnapshotFocus: 'Topics: {focus}.', modelFocusCoding: 'coding', modelFocusReasoning: 'reasoning', modelFocusAgents: 'agents',
    modelFocusMultilingual: 'multilingual', modelFocusVision: 'vision', modelFocusImage: 'image generation', modelFocusSpeech: 'speech synthesis',
    modelFocusTranscription: 'transcription', modelFocusEmbedding: 'embeddings', modelFocusRoleplay: 'creative writing', modelFocusMath: 'math',
    modelDescriptionVision: 'Text and image input with text output.', modelDescriptionReasoning: 'Reasoning model with text and image input.',
    modelDescriptionImage: 'Generate and edit images from text or images.', modelDescriptionEmbedding: 'Convert text to vectors for search and similarity.',
    modelDescriptionSpeech: 'Convert text to speech.', modelDescriptionTranscription: 'Convert speech to text.',
    modelDescriptionFishWeb: 'Generate speech using Fish Audio website-plan credits.',
    modelDescriptionPixaiImage: 'PixAI image generation model version.', modelDescriptionPixaiVideo: 'PixAI image-reference video model.',
    modelFeature4oMini: 'A fast, affordable small model.', modelFeature4o: 'A fast, flexible general-purpose GPT model.',
    modelFeature41Mini: 'A smaller GPT-4.1 with long context.', modelFeature41: 'GPT-4.1 with a long context window.',
    modelFeature5Mini: 'A faster, cost-efficient GPT-5 model.', modelFeature5Nano: 'A low-latency, low-cost GPT-5 model.',
    modelFeatureImageMini: 'A cost-efficient GPT Image 1 model.', modelFeatureImage15: 'Emphasizes instruction and prompt adherence.',
    modelFeatureImage2: 'High-fidelity image model with flexible sizes.',
    modelFeatureEmbeddingSmall: 'A small third-generation embedding model.', modelFeatureEmbeddingLarge: 'A third-generation embedding model for multilingual tasks.',
    modelFeatureTtsSpeed: 'A voice model optimized for speed.', modelFeatureTtsQuality: 'A voice model optimized for quality.',
    modelFeatureTtsMini: 'A voice model built on GPT-4o mini.', modelFeatureWhisper: 'A general-purpose multilingual speech model.',
    modelFeatureTranscribe: 'Improved recognition accuracy compared with original Whisper models.',
    modelFeatureFish21: 'Emphasizes low latency and multilingual voice.', modelFeatureFishDrama: 'Emphasizes emotional expression and natural-language direction.',
    modelPriceText: 'Text: ${input} input / ${output} output per 1M tokens',
    modelPriceTextInput: 'Text input: ${input} / 1M tokens', modelPriceTextOutput: 'Text output: ${output} / 1M tokens',
    modelPriceAudioOutput: 'Audio output: ${output} / 1M tokens', modelPriceImageInput: 'Image input: ${input} / 1M tokens',
    modelPriceImageOutput: 'Image output: ${output} / 1M tokens',
    modelPricePromotion: 'Promotional: ${value} / 1M UTF-8 bytes through 2026-11-30 Pacific time',
    modelPriceStandard: 'Standard: ${standard} / 1M UTF-8 bytes',
    modelPriceInput: '${input} input per 1M tokens', modelPriceCharacters: '${value} per 1M characters',
    modelPriceAudioTokens: '${input} text input / ${output} audio output per 1M tokens',
    modelPriceMinutes: '${value} per minute', modelPriceEstimatedMinutes: 'About ${value} per minute; billed by tokens',
    modelPriceImage: '${text} text input; ${input} image input / ${output} image output per 1M tokens',
    modelPriceImageVariable: 'Billed by text and image tokens; see the official pricing.',
    modelPriceFishWeb: 'Website plan: 1 credit per UTF-8 byte; another team’s professional voice may cost twice as much.',
    modelPriceFishMediaDefault: '{value} credits by default',
    modelPriceFishFree: 'Free API access through 2026-11-30; confirm the time with the provider. Fair use applies.',
    modelPriceFishApi: '${value} per 1M UTF-8 bytes',
    modelPriceFishPromo: 'Promotional ${value} per 1M UTF-8 bytes through 2026-11-30 Pacific time; standard ${standard}.',
    modelPricePixai: 'Uses credits; cost depends on the model and generation settings.',
    modelPriceProxy: 'Cost depends on the subscription or upstream provider.',
    modelPriceSource: 'Official source', modelPriceReviewed: 'Official pricing reviewed {date}; the provider’s bill determines actual cost.',
    modelPriceDeepseekOff: 'Off-peak: ${input} input / ${output} output per 1M tokens',
    modelPriceDeepseekPeak: 'Peak: ${input} input / ${output} output per 1M tokens',
    modelPriceDeepseekCache: 'Cache hit: ${off}–${peak} per 1M tokens',
    modelPriceGo: 'Plan allowance: ${input} input / ${output} output per 1M tokens',
    modelPriceGoNote: 'Long context or peak rates can differ; overages may use credits.',
    modelPriceRouterNote: 'Other modalities, cache and routing can cost extra.',
    modelPriceRouterInput: 'Input: ${input} / 1M tokens', modelPriceRouterOutput: 'Output: ${output} / 1M tokens',
    deepseekToolsTab: 'Tools', deepseekToolId: 'Tool ID', deepseekToolEndpoint: 'Endpoint',
    deepseekGeneralEndpoint: 'Unified', deepseekNativeEndpoint: 'Native', deepseekCapability: 'Capability',
    deepseekSearch: 'Web search', deepseekSearchDetail: 'Search the web and return structured results.',
    deepseekFetch: 'Read webpage', deepseekFetchDetail: 'Fetch a webpage as Markdown.',
    deepseekOcr: 'Text recognition', deepseekOcrDetail: 'Recognize text page by page in images, PDF, Word, or PowerPoint.',
    deepseekAsr: 'Speech transcription', deepseekAsrDetail: 'Transcribe WAV or Ogg Opus audio.',
    deepseekTts: 'Speech synthesis', deepseekTtsDetail: 'Synthesize speech as WAV or PCM.',
    deepseekSearchPrice: '$0.75 / 1,000 requests with results', deepseekOcrPrice: '$0.225 / 1,000 pages',
    deepseekAsrPrice: 'Limited-time $0.058 / hour', deepseekTtsPrice: 'Limited-time $0.225 / 10,000 billable characters; Chinese characters count twice',
    modelLogsEmpty: 'No calls can be attributed to this upstream yet',
    modelLogsLegacy: 'Older records may not contain upstream information.', modelStatusLabel: '{name}, {status}', modelAuthorization: 'Authorization status',
    modelLogsUsage: 'Usage', modelUsageTokens: '{count} tokens', modelUsageImages: '{count} images',
    modelUsageVideo: '{count} video seconds', modelUsageAudio: '{count} audio requests',
    gatewayDiscardTitle: 'Leave editing?', gatewayDiscardDetail: 'This form has unsaved changes.',
    gatewaySaveAndLeave: 'Save and leave', gatewayResetForm: 'Reset form', gatewayResetTitle: 'Reset this form?',
    gatewayResetDetail: 'Restore the values from when this form opened. Saved data will not change.', gatewayResetConfirm: 'Reset',
    gatewayFieldHelp: 'Help for {field}', gatewayShowSavedCredential: 'Show saved upstream API key', gatewayHideSavedCredential: 'Hide saved upstream API key',
    gatewaySavedCredential: 'Saved upstream API key', gatewayRevealFailed: 'Could not read the saved API key.', gatewayUndoClear: 'Undo clear',
    gatewayDiscard: 'Discard changes', gatewayStay: 'Continue editing', gatewayBackDetail: 'Back to upstream details',
    gatewayAccountDetail: 'User quota details', gatewayBackAccounts: 'Back to user quotas', gatewayBackAccountDetail: 'Back to user quota details',
    gatewayViewAccount: 'View user quota · {name}', gatewayBackKeys: 'Back to access keys',
  },
}

export function createGatewayPages({ React, ui, icons, useTranslation, useRevalidatedResource, LocalModelPage, request = requestModelServices }) {
  const { useCallback, useEffect, useLayoutEffect, useMemo, useState, useId, useRef } = React
  const { Button, ConfirmAction, Dialog, DialogPanel, Popover, PopoverTrigger, PopoverContent, ResourceTable, StatusMessage, Select,
    Tabs, TabsList, TabsTrigger, TabsContent } = ui
  const ToolbarButton = ui.ToolbarButton ?? (({ label, icon: Icon, ...props }) => <Button {...props} type="button" size="icon" variant="ghost"
    aria-label={label} title={label}><Icon className="size-5" size={20} strokeWidth={1.8} aria-hidden="true" /></Button>)
  const PageToolbar = ui.PageToolbar ?? (({ children, className }) => <div className={className}>{children}</div>)
  const useWorkspaceBreadcrumbs = ui.useWorkspaceBreadcrumbs ?? (() => false)
  const useWorkspaceNavigation = ui.useWorkspaceNavigation ?? (() => null)
  const useSharedFormGuard = ui.usePageFormGuard ?? (() => null)
  const upstreamViewParams = ['model-upstream-tab', 'model-upstream-category', 'model-upstream-extension-tab',
    'model-upstream-discovery-kind', 'model-upstream-discovery-q', 'local-model-q', 'local-model-loaded']
  const upstreamTabs = new Set(['models', 'tools', 'logs', 'accounts', 'config', 'extensions', 'runtime', 'all'])
  const upstreamCategories = new Set(['all', 'text', 'image', 'lora', 'video', 'speech', 'transcription', 'audio', 'embedding', 'unclassified'])
  function readUpstreamView(search) {
    const params = new URLSearchParams(search)
    const tab = params.get('model-upstream-tab'), category = params.get('model-upstream-category')
    const extension = params.get('model-upstream-extension-tab')
    return { tab: upstreamTabs.has(tab) ? tab : 'models', category: upstreamCategories.has(category) ? category : 'all',
      extension: extension === 'store' ? 'store' : 'installed' }
  }
  function pushLocation(navigation, href) {
    if (navigation?.navigate) navigation.navigate(href)
    else window.history.pushState(window.history.state, '', href)
  }
  const { Activity, AlertCircle, ArrowLeft, ArrowRight, BrainCircuit, ChevronDown, Clock, Copy, Cpu, Eye, EyeOff, Globe, Info, KeyRound, Layers,
    LayoutGrid, Pencil, Plus, RotateCcw, Save, Search, Server, Settings, Shield, Trash, X } = icons
  const LocalIcon = Cpu ?? Server
  const route = path => '#/app/plugins/model-services/' + path
  const number = (value, locale) => Number.isFinite(value) ? value.toLocaleString(locale) : '—'
  const visibleGatewayUpstreams = rows => (rows ?? []).filter(item => !item.localModelService && !(item.managed && !item.enabled))
  const upstreamName = (item, t) => item?.managed && item.name === '本机订阅代理' ? t('gatewayManagedType') : item?.name
  const date = (value, locale) => {
    if (!value) return '—'
    const parsed = new Date(value)
    return Number.isNaN(parsed.getTime()) ? '—' : parsed.toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })
  }
  const filtered = (items, query, fields) => {
    const normalized = query.trim().toLocaleLowerCase()
    return normalized ? items.filter(item => fields(item).some(value => String(value ?? '').toLocaleLowerCase().includes(normalized))) : items
  }
  const read = (path, enabled = true) => {
    const callback = useCallback(signal => request(path, { signal }), [path])
    return useRevalidatedResource(enabled ? callback : null, 30_000, { keepLastValue: true })
  }
  const readUsers = enabled => {
    const callback = useCallback(async signal => {
      const response = await fetch('/v1/actions/identity.list-subjects', { method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ input: {} }), signal })
      if (!response.ok) throw new Error('Unavailable')
      const payload = await response.json()
      return (payload.result?.subjects ?? []).filter(user => ['user', 'service'].includes(user.kind))
    }, [])
    return useRevalidatedResource(enabled ? callback : null, 30_000, { keepLastValue: true })
  }
  const readGroups = enabled => {
    const callback = useCallback(async signal => {
      const response = await fetch('/v1/actions/identity.list-groups', { method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ input: {} }), signal })
      if (!response.ok) throw new Error('Unavailable')
      const payload = await response.json()
      return payload.result?.groups ?? []
    }, [])
    return useRevalidatedResource(enabled ? callback : null, 30_000, { keepLastValue: true })
  }

  const loadAccountAvatar = createAccountAvatarLoader()
  function FallbackAvatar({ src, name, kind, status, className, ...props }) {
    const [failed, setFailed] = useState(false)
    useEffect(() => { setFailed(false) }, [src])
    const safeSource = isValidAccountAvatar(src) && !failed ? src : null
    const safeName = typeof name === 'string' && name ? name : null
    const Icon = kind === 'service' ? Cpu : icons.Users
    return <span {...props} className={['gateway-avatar-fallback', className].filter(Boolean).join(' ')}>
      {safeSource ? <img src={safeSource} alt="" draggable={false} onError={() => setFailed(true)} /> : kind !== 'service' && safeName
        ? <span className="gateway-avatar-fallback-initial">{Array.from(safeName)[0]?.toUpperCase()}</span>
        : <Icon size={17} aria-hidden="true" />}
      {status && <span className="gateway-avatar-fallback-status" data-tone={status.tone} aria-hidden="true" />}
    </span>
  }
  const Avatar = ui.Avatar ?? FallbackAvatar

  function AccountAvatar({ item, user, allowed, t }) {
    const slot = useRef(null)
    const [visible, setVisible] = useState(false), [avatar, setAvatar] = useState(null)
    const isUser = user?.kind === 'user'
    useEffect(() => {
      if (!allowed || !isUser) { setVisible(false); setAvatar(null); return }
      const element = slot.current
      if (!element) return
      if (typeof IntersectionObserver !== 'function') {
        const root = element.closest('.gateway-account-cards')
        const check = () => {
          const rect = element.getBoundingClientRect(), bounds = root?.getBoundingClientRect() ??
            { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight }
          setVisible(rect.width > 0 && rect.height > 0 && rect.right > bounds.left && rect.left < bounds.right &&
            rect.bottom > bounds.top && rect.top < bounds.bottom && rect.right > 0 && rect.bottom > 0 &&
            rect.left < window.innerWidth && rect.top < window.innerHeight)
        }
        root?.addEventListener('scroll', check, { passive: true })
        window.addEventListener('resize', check)
        window.addEventListener('scroll', check, { passive: true })
        check()
        return () => { root?.removeEventListener('scroll', check); window.removeEventListener('resize', check); window.removeEventListener('scroll', check) }
      }
      const observer = new IntersectionObserver(entries => {
        const entry = entries.find(value => value.target === element)
        if (entry) setVisible(entry.isIntersecting)
      }, { root: element.closest('.gateway-account-cards') })
      observer.observe(element)
      return () => observer.disconnect()
    }, [allowed, isUser, item.userId])
    useEffect(() => {
      if (!allowed || !isUser || !visible) { setAvatar(null); return }
      let stopped = false, current, timer
      function pause() {
        clearTimeout(timer); current?.abort(); current = undefined
        setAvatar(null)
      }
      function reload() {
        if (stopped) return
        if (document.hidden || navigator.onLine === false || !document.hasFocus()) { pause(); return }
        if (current) return
        clearTimeout(timer)
        const controller = new AbortController()
        current = controller
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])
        loadAccountAvatar(item.userId, signal).then(value => {
          if (!stopped && current === controller && !controller.signal.aborted) {
            setAvatar(!signal.aborted && !document.hidden && document.hasFocus() && navigator.onLine !== false ? value : null)
          }
        }).finally(() => {
          if (!stopped && current === controller && !controller.signal.aborted) {
            current = undefined
            timer = setTimeout(reload, 30_000)
          }
        })
      }
      document.addEventListener('visibilitychange', reload)
      window.addEventListener('focus', reload)
      window.addEventListener('blur', pause)
      window.addEventListener('online', reload)
      window.addEventListener('offline', pause)
      reload()
      return () => {
        stopped = true; clearTimeout(timer); current?.abort()
        document.removeEventListener('visibilitychange', reload)
        window.removeEventListener('focus', reload)
        window.removeEventListener('blur', pause)
        window.removeEventListener('online', reload)
        window.removeEventListener('offline', pause)
      }
    }, [allowed, isUser, item.userId, visible])
    const status = t(item.enabled ? 'gatewayEnabledState' : 'gatewayDisabledState')
    const kind = user?.kind === 'service' ? 'service' : 'user'
    return <span className="gateway-account-avatar-slot" ref={slot}>
      <Avatar className="gateway-account-avatar" src={allowed && isUser && visible ? avatar : null}
        name={user?.username ?? null} kind={kind} status={{ label: status, tone: item.enabled ? 'success' : 'neutral' }}
        data-enabled={item.enabled ? 'true' : 'false'} data-kind={user?.kind ?? 'unknown'} title={status} aria-hidden="true" />
    </span>
  }

  function Feedback({ state, t }) {
    if (state.phase === 'loading') return <StatusMessage kind="info">{t('gatewayLoading')}</StatusMessage>
    if (state.phase !== 'unavailable') return null
    return <div className="gateway-feedback"><StatusMessage kind="error">
      {t(state.value ? 'gatewayStale' : 'gatewayUnavailable')}
    </StatusMessage></div>
  }

  function Unavailable({ t }) {
    return <section className="gateway-notice" role="status"><AlertCircle size={19} aria-hidden="true" />
      <div><strong>{t('gatewayNotReady')}</strong><p>{t('gatewayNotReadyDetail')}</p></div>
    </section>
  }

  function CopyControl({ value, label, t }) {
    const [feedback, setFeedback] = useState('')
    async function copy() {
      try { await navigator.clipboard.writeText(value); setFeedback(t('gatewayCopied')) }
      catch { setFeedback(t('gatewayCopyFailed')) }
    }
    return <span className="gateway-copy"><Button type="button" size="icon" variant="ghost" title={label} aria-label={label} onClick={copy}>
      <Copy size={16} aria-hidden="true" /></Button><span className="gateway-copy-status" role="status">{feedback}</span></span>
  }

  function Empty({ icon: Icon, title, detail, children }) {
    return <section className="gateway-empty"><span className="gateway-empty-icon"><Icon size={24} aria-hidden="true" /></span>
      <h2>{title}</h2><p>{detail}</p>{children}</section>
  }

  function useEditorGuard(active, dirty, pending, saveRef, navigation) {
    const [intent, setIntent] = useState(null)
    const bypass = useRef(false)
    const bypassVersion = useRef(0)
    const wasActive = useRef(Boolean(active))
    if (active && !wasActive.current) { bypass.current = false; bypassVersion.current++ }
    wasActive.current = Boolean(active)
    const ask = useCallback(action => {
      if (pending) return
      if (dirty) setIntent({ action })
      else action()
    }, [dirty, pending])
    const state = useRef(null)
    const currentUrl = useRef(window.location.href)
    if (active) currentUrl.current = window.location.href
    state.current = { active, dirty, pending, ask, navigation }
    useEffect(() => {
      const beforeUnload = event => {
        if (bypass.current || !state.current.active || !(state.current.dirty || state.current.pending)) return
        event.preventDefault(); event.returnValue = ''
      }
      const interceptLink = event => {
        if (!state.current.active || !(state.current.dirty || state.current.pending) || bypass.current || event.defaultPrevented || event.button !== 0 ||
            event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
        const anchor = event.target?.closest?.('a[href]')
        if (!anchor || anchor.target === '_blank' || anchor.hasAttribute('download')) return
        if (anchor.href === window.location.href && !anchor.closest('#module-list')) return
        event.preventDefault(); event.stopPropagation()
        const destination = new URL(anchor.href)
        if (destination.origin === window.location.origin) {
          for (const key of ['model-upstream-editor', 'model-upstream-editor-from',
            'model-account-editor', 'model-account-editor-from', 'model-key-editor']) destination.searchParams.delete(key)
          if (anchor.closest('#module-list')) for (const key of ['model-upstream', 'model-account']) destination.searchParams.delete(key)
        }
        state.current.ask(() => {
          if (destination.origin === window.location.origin && state.current.navigation?.navigate) {
            state.current.navigation.navigate(destination.pathname + destination.search + destination.hash)
          } else window.location.assign(destination.href)
        })
      }
      const interceptHistory = event => {
        const current = currentUrl.current
        if (!state.current.active || !(state.current.dirty || state.current.pending) || bypass.current || window.location.href === current) return
        const destination = window.location.href
        event.stopImmediatePropagation()
        if (state.current.navigation?.navigate) {
          const url = new URL(current); state.current.navigation.navigate(url.pathname + url.search + url.hash)
        } else window.history.pushState(window.history.state, '', current)
        state.current.ask(() => {
          if (state.current.navigation?.replace) {
            const url = new URL(destination); state.current.navigation.replace(url.pathname + url.search + url.hash)
          } else {
            window.history.replaceState(window.history.state, '', destination)
            window.dispatchEvent(new PopStateEvent('popstate', { state: window.history.state }))
          }
        })
      }
      window.addEventListener('beforeunload', beforeUnload)
      document.addEventListener('click', interceptLink, true)
      window.addEventListener('popstate', interceptHistory, true)
      return () => {
        window.removeEventListener('beforeunload', beforeUnload)
        document.removeEventListener('click', interceptLink, true)
        window.removeEventListener('popstate', interceptHistory, true)
      }
    }, [])
    function run(action) {
      if (!action) return
      bypass.current = true
      const version = ++bypassVersion.current
      action()
      setTimeout(() => { if (bypassVersion.current === version) bypass.current = false }, 1000)
    }
    function proceed() { const action = intent?.action; setIntent(null); run(action) }
    function saveAndLeave() { const action = intent?.action; setIntent(null); if (action) saveRef.current?.(() => run(action)) }
    return { ask, intent, dismiss: () => setIntent(null), proceed, saveAndLeave }
  }

  function DiscardPrompt({ guard, t }) {
    return <Dialog open={Boolean(guard.intent)} onOpenChange={open => { if (!open) guard.dismiss() }}>
      <DialogPanel title={t('gatewayDiscardTitle')} icon={<AlertCircle size={19} aria-hidden="true" />}
        description={t('gatewayDiscardDetail')} closeLabel={t('close')}
        footer={<><Button type="button" variant="outline" onClick={guard.dismiss}>{t('gatewayStay')}</Button>
          <Button type="button" onClick={guard.saveAndLeave}>{t('gatewaySaveAndLeave')}</Button>
          <Button type="button" variant="destructive" onClick={guard.proceed}>{t('gatewayDiscard')}</Button></>} />
    </Dialog>
  }

  function useEditorSaveRequest(formRef, saveRef, canSubmit, pending) {
    const afterSave = useRef(null)
    useLayoutEffect(() => {
      if (!saveRef) return
      saveRef.current = (action, onFailure) => {
        const form = formRef.current
        if (!form || !canSubmit || pending || !form.reportValidity()) return false
        const wrapped = () => action?.()
        wrapped.onFailure = onFailure
        afterSave.current = wrapped
        form.requestSubmit()
        return true
      }
      return () => { saveRef.current = null }
    }, [formRef, saveRef, canSubmit, pending])
    useEffect(() => () => { afterSave.current = null }, [])
    return afterSave
  }

  function EditorToolbar({ formId, pending, canSubmit, dirty, onClose, onReset, t }) {
    if (ui.PageFormActions) {
      const Actions = ui.PageFormActions
      return <Actions formId={formId} onCancel={onClose} onReset={onReset} dirty={dirty} pending={pending} saveDisabled={!canSubmit} />
    }
    return <LegacyEditorToolbar {...{ formId, pending, canSubmit, dirty, onClose, onReset, t }} />
  }

  function LegacyEditorToolbar({ formId, pending, canSubmit, dirty, onClose, onReset, t }) {
    const [confirmReset, setConfirmReset] = useState(false)
    return <>
      <PageToolbar align="end" className="gateway-header-actions">
        <Button type="button" size="icon" variant="ghost" aria-label={t('gatewayCancel')} title={t('gatewayCancel')} disabled={pending} onClick={onClose}><X size={19} aria-hidden="true" /></Button>
        <Button type="button" size="icon" variant="ghost" aria-label={t('gatewayResetForm')} title={t('gatewayResetForm')} disabled={pending || !dirty} onClick={() => setConfirmReset(true)}><RotateCcw size={19} aria-hidden="true" /></Button>
        <Button type="submit" form={formId} size="icon" variant="ghost" aria-label={t(pending ? 'gatewaySaving' : 'gatewaySave')} title={t(pending ? 'gatewaySaving' : 'gatewaySave')} disabled={pending || !canSubmit}><Save size={19} aria-hidden="true" /></Button>
      </PageToolbar>
      <Dialog open={confirmReset} onOpenChange={setConfirmReset}><DialogPanel title={t('gatewayResetTitle')} icon={<RotateCcw size={19} aria-hidden="true" />}
        description={t('gatewayResetDetail')} closeLabel={t('close')} footer={<>
          <Button type="button" variant="outline" onClick={() => setConfirmReset(false)}>{t('gatewayCancel')}</Button>
          <Button type="button" onClick={() => { onReset(); setConfirmReset(false) }}>{t('gatewayResetConfirm')}</Button>
        </>} /></Dialog>
    </>
  }

  function FieldHelp({ label, text: description, t }) {
    if (ui.FieldHelp) {
      const Help = ui.FieldHelp
      return <Help description={description} />
    }
    return <LegacyFieldHelp label={label} text={description} t={t} />
  }

  function LegacyFieldHelp({ label, text: description, t }) {
    const [open, setOpen] = useState(false)
    const timer = useRef(null)
    useEffect(() => () => clearTimeout(timer.current), [])
    function show() { clearTimeout(timer.current); setOpen(true) }
    function later() { clearTimeout(timer.current); timer.current = setTimeout(() => setOpen(false), 180) }
    return <Popover open={open} onOpenChange={setOpen}><PopoverTrigger asChild>
      <button type="button" className="gateway-field-help" aria-label={t('gatewayFieldHelp', { field: label })}
        onPointerEnter={event => { if (event.pointerType === 'mouse') show() }} onPointerLeave={event => { if (event.pointerType === 'mouse') later() }}
        onFocus={event => { if (event.currentTarget.matches(':focus-visible')) show() }} onBlur={later}><Info size={16} aria-hidden="true" /></button>
    </PopoverTrigger><PopoverContent align="start" className="gateway-field-help-content" onOpenAutoFocus={event => event.preventDefault()}
      onPointerEnter={show} onPointerLeave={later}>{description}</PopoverContent></Popover>
  }

  function useFormGuard(active, dirty, pending, saveRef, navigation, t) {
    const fallback = useEditorGuard(!ui.usePageFormGuard && active, dirty, pending, saveRef, navigation)
    const shared = useSharedFormGuard({ dirty: Boolean(active && dirty), pending: Boolean(active && pending), onSave: () => new Promise(resolve => {
      const started = saveRef.current?.(() => resolve(true), () => resolve(false))
      if (!started) resolve(false)
    }) })
    return shared ? { ask: shared.attempt, dialog: shared.dialog } : { ask: fallback.ask, dialog: <DiscardPrompt guard={fallback} t={t} /> }
  }

  function useFocusAfterEditor(active, detail, addSelector, rowId) {
    const wasActive = useRef(Boolean(active))
    useEffect(() => {
      const shouldRestore = wasActive.current && !active
      wasActive.current = Boolean(active)
      if (!shouldRestore) return
      const frame = requestAnimationFrame(() => {
        const row = rowId && [...document.querySelectorAll('.gateway-card')].find(item => item.dataset.resourceId === rowId)
        const target = detail ? document.querySelector('.gateway-header-actions .gateway-row-edit') :
          row?.querySelector('.gateway-row-edit') ?? document.querySelector(addSelector)
        target?.focus()
      })
      return () => cancelAnimationFrame(frame)
    }, [active, detail, addSelector, rowId])
  }

  function GatewayHelp({ endpoint, t }) {
    const modelsExample = `GET ${endpoint}/models\nAuthorization: Bearer <MODEL_GATEWAY_KEY>`
    const chatExample = `POST ${endpoint}/chat/completions\nAuthorization: Bearer <MODEL_GATEWAY_KEY>\nContent-Type: application/json\n\n{\n  "model": "YOUR_MODEL_ID",\n  "messages": [{ "role": "user", "content": "Hello" }],\n  "max_tokens": 256\n}`
    const routes = [
      ['gatewayHelpTextApi', '/chat/completions · /responses · /embeddings'],
      ['gatewayHelpImageApi', '/images/generations · /images/edits'],
      ['gatewayHelpVideoApi', '/videos · /videos/{id} · /videos/{id}/content'],
      ['gatewayHelpAudioApi', '/audio/speech · /audio/transcriptions · /audio/translations'],
    ]
    return <div className="gateway-help-scroll" role="region" aria-label={t('gatewayHelp')} tabIndex={0}><div className="gateway-help-content">
      <section><h2><KeyRound size={19} aria-hidden="true" />{t('gatewayHelpSetup')}</h2>
        <p>{t('gatewayHelpSetupText')}</p><p>{t('gatewayHelpAuth')}</p></section>
      <section><h2><Globe size={19} aria-hidden="true" />{t('gatewayHelpConnect')}</h2>
        <p>{t('gatewayHelpBase')}</p><div className="gateway-help-address"><code>{endpoint}</code>
          <CopyControl value={endpoint} label={t('gatewayCopyEndpoint')} t={t} /></div>
        <p>{t('gatewayHelpClient')}</p>
        <p>{t('gatewayHelpModels')}</p><pre><code>{modelsExample}</code></pre><p>{t('gatewayHelpModelsNote')}</p>
        <p>{t('gatewayHelpChat')}</p><pre><code>{chatExample}</code></pre>
      </section>
      <section><h2><Layers size={19} aria-hidden="true" />{t('gatewayHelpInterfaces')}</h2>
        <p>{t('gatewayHelpInterfaceNote')}</p><dl>{routes.map(([label, paths]) => <div key={label}>
          <dt>{t(label)}</dt><dd><code>{paths}</code></dd></div>)}</dl>
        <h3>{t('gatewayHelpNativeApi')}</h3><p>{t('gatewayHelpNativeText')}</p><p>{t('gatewayHelpAsync')}</p>
      </section>
      <section><h2><Shield size={19} aria-hidden="true" />{t('gatewayHelpLimits')}</h2>
        <p>{t('gatewayHelpLimitsText')}</p><p>{t('gatewayHelpErrors')}</p></section>
    </div></div>
  }

  function Overview() {
    const { t, locale } = useTranslation()
    const navigation = useWorkspaceNavigation()
    const [helpOpen, setHelpOpen] = useState(() => new URLSearchParams(window.location.search).get('gateway-help') === '1')
    const previousHelp = useRef(helpOpen)
    useEffect(() => {
      const sync = () => setHelpOpen(new URLSearchParams(window.location.search).get('gateway-help') === '1')
      window.addEventListener('popstate', sync)
      return () => window.removeEventListener('popstate', sync)
    }, [])
    useEffect(() => {
      if (navigation) setHelpOpen(new URLSearchParams(navigation.search).get('gateway-help') === '1')
    }, [navigation?.search])
    useEffect(() => {
      const restore = previousHelp.current && !helpOpen
      previousHelp.current = helpOpen
      if (!restore) return
      const frame = requestAnimationFrame(() => document.querySelector('.gateway-help-button')?.focus())
      return () => cancelAnimationFrame(frame)
    }, [helpOpen])
    function helpUrl(open) {
      const url = new URL(window.location.href)
      if (open) url.searchParams.set('gateway-help', '1'); else url.searchParams.delete('gateway-help')
      return url.pathname + url.search + url.hash
    }
    function showHelp(open, event) {
      event?.preventDefault()
      const href = helpUrl(open)
      if (navigation?.navigate) navigation.navigate(href)
      else window.history.pushState(window.history.state, '', href)
      setHelpOpen(open)
    }
    const hasHostBreadcrumbs = useWorkspaceBreadcrumbs(helpOpen ? [{ label: t('gatewayHelp'), icon: icons.CircleHelp ?? Info }] : [],
      { back: helpOpen ? { label: t('gatewayHelpBack'), href: helpUrl(false), onActivate: event => showHelp(false, event) } : undefined })
    const resource = read('gateway/overview')
    const data = resource.state.value
    const counts = data?.counts ?? {}
    const hasVisibleCounts = Number.isSafeInteger(counts.visibleUpstreams) && counts.visibleUpstreams >= 0 &&
      Number.isSafeInteger(counts.enabledVisibleUpstreams) && counts.enabledVisibleUpstreams >= 0 &&
      counts.enabledVisibleUpstreams <= counts.visibleUpstreams
    const upstreamResource = read('gateway/upstreams', Boolean(data?.available && data.canManage && !hasVisibleCounts))
    const inventory = read('services', Boolean(data?.available && data.canManage))
    const listedUpstreams = !hasVisibleCounts && upstreamResource.state.value && inventory.state.value
      ? [...visibleGatewayUpstreams(upstreamResource.state.value.upstreams),
        ...(inventory.state.value.services ?? []).map(() => ({ enabled: true }))] : null
    const localCount = inventory.state.value ? (inventory.state.value.services ?? []).length : null
    const visibleEnabled = localCount !== null && hasVisibleCounts ? counts.enabledVisibleUpstreams + localCount :
      listedUpstreams?.filter(item => item.enabled).length
    const visibleTotal = localCount !== null && hasVisibleCounts ? counts.visibleUpstreams + localCount : listedUpstreams?.length ?? null
    const usage = data?.usage ?? {}
    const endpoint = data?.endpoint && new URL(data.endpoint, window.location.origin).href
    const helpEndpoint = endpoint ?? new URL('/v1/plugins/model-services/v1', window.location.origin).href
    const links = [
      { path: 'upstreams', label: t('gatewayUpstreamCount'), value: visibleEnabled, total: visibleTotal, Icon: Server },
      { path: 'keys', label: t('gatewayKeyCount'), value: counts.enabledKeys, total: counts.keys, Icon: KeyRound },
      { path: 'usage', label: t('gatewayRequestCount'), value: counts.requests, Icon: Activity },
    ]
    if (helpOpen) return <div className="gateway-page gateway-resource-page">
      {!hasHostBreadcrumbs && <PageToolbar className="gateway-toolbar"><ToolbarButton label={t('gatewayHelpBack')} icon={ArrowLeft}
        onClick={event => showHelp(false, event)} /></PageToolbar>}
      <GatewayHelp endpoint={helpEndpoint} t={t} />
    </div>
    return <div className="gateway-page">
      <PageToolbar align="end" className="gateway-header-actions"><ToolbarButton className="gateway-help-button"
        label={t('gatewayHelp')} icon={icons.CircleHelp ?? Info} onClick={event => showHelp(true, event)} /></PageToolbar>
      <Feedback {...resource} t={t} />
      {data && <>
        {!data.available && <Unavailable t={t} />}
        {data.available && !data.canManage && !data.account?.enabled && <p className="gateway-subscription-note"><Shield size={17} aria-hidden="true" />{t('gatewayNoAccount')}</p>}
        {data.available && (data.canManage || data.account?.enabled) && <><div className="gateway-metrics">{links.filter(item => data.canManage || !['upstreams', 'keys'].includes(item.path)).map(({ path, label, value, total, Icon }) =>
          <a href={route(path)} className="gateway-metric" key={path}><span className="gateway-metric-heading"><Icon size={17} aria-hidden="true" />{label}</span>
            <strong>{number(value, locale)}{total !== undefined && <small> / {number(total, locale)}</small>}</strong>
            <ArrowRight className="gateway-metric-arrow" size={17} aria-hidden="true" /></a>)}</div>
        <section className="gateway-usage-summary"><div className="gateway-section-heading">
          <div><h2><Activity size={18} aria-hidden="true" />{t('gatewayTotalTokens')}</h2>
            <strong>{number(usage.totalTokens, locale)}</strong>
            <p>{t('gatewayTokenDetail', { prompt: number(usage.promptTokens, locale), completion: number(usage.completionTokens, locale) })}</p></div>
          <Button asChild variant="ghost" size="icon"><a href={route('usage')} title={t('gatewayUsage')} aria-label={t('gatewayUsage')}>
            <ArrowRight size={18} aria-hidden="true" /></a></Button>
        </div>
          {(usage.uncertainRequests > 0 || usage.reservedTokens > 0) && <div className="gateway-pending">
            <Clock size={16} aria-hidden="true" />{t('gatewayUncertain')}: {number(usage.uncertainRequests, locale)}
            <span>·</span>{t('gatewayReserved')}: {number(usage.reservedTokens, locale)}
          </div>}
        </section></>}
      </>}
    </div>
  }

  function SearchBox({ label, value, onChange, className = '', queryParam = 'q' }) {
    if (ui.ToolbarSearch) {
      const ToolbarSearch = ui.ToolbarSearch
      return <ToolbarSearch label={label} value={value} onChange={onChange} placeholder={label} queryParam={queryParam} />
    }
    return <label className={`gateway-search ${className}`}><Search size={17} aria-hidden="true" /><span className="model-services-sr-only">{label}</span>
      <input type="search" placeholder={label} value={value} onChange={event => onChange(event.target.value)} /></label>
  }

  function SectionStatus({ overview, resource, t, allowUser = false, allowLocal = false }) {
    const gatewayPermitted = overview.state.value?.canManage || allowUser && overview.state.value?.account?.enabled
    const permitted = gatewayPermitted || allowLocal
    return <><Feedback {...overview} t={t} />
      {overview.state.value?.available && gatewayPermitted && <Feedback {...resource} t={t} />}
      {overview.state.value && !overview.state.value.available && !allowLocal && <Unavailable t={t} />}
      {overview.state.value?.available && !permitted &&
        <p className="gateway-subscription-note"><Shield size={17} aria-hidden="true" />{t(allowUser ? 'gatewayNoAccount' : 'gatewayNoPermission')}</p>}
    </>
  }

  function UpstreamEditor({ item, onClose, onSaved, onDirtyChange, onPendingChange, canSubmit, managedAvailable, managedSource,
    localSettings, localSettingsPhase, localCanConfigure, localSource, saveRef, t }) {
    const formId = useId()
    const formRef = useRef(null)
    const credentialId = useId(), baseUrlId = useId(), modelsId = useId(), managementKeyId = useId(), balanceKeyId = useId()
    const initialName = useRef(upstreamName(item, t) ?? '')
    const [name, setName] = useState(initialName.current)
    const [baseUrl, setBaseUrl] = useState(item?.baseUrl ?? '')
    const [credential, setCredential] = useState('')
    const [provider, setProvider] = useState(item?.localInventory ? 'local-service' : item?.provider ?? 'openai-compatible')
    const [localProvider, setLocalProvider] = useState(item?.localProvider ?? localSettings?.provider ?? 'ollama')
    const [localPort, setLocalPort] = useState(String(item?.localPort ?? localSettings?.port ?? 11434))
    const [localEnabled, setLocalEnabled] = useState(item?.localInventory ? item.enabled : true)
    const [localGatewayEnabled, setLocalGatewayEnabled] = useState(Boolean(localSettings?.gatewayEnabled))
    const [localModels, setLocalModels] = useState((localSettings?.models ?? []).join('\n'))
    const [localCapabilities, setLocalCapabilities] = useState(localSettings?.capabilities ?? [])
    const [localModelCapabilities, setLocalModelCapabilities] = useState(localSettings?.modelCapabilities ?? {})
    const localBaseline = useRef(localSettings ?? null)
    const [localRevision, setLocalRevision] = useState(localSettings?.revision ?? null)
    const localEdited = useRef(false)
    const [selectedCapabilities, setCapabilities] = useState(item?.capabilities ?? ['chat'])
    const [modelCapabilities, setModelCapabilities] = useState(item?.modelCapabilities ?? {})
    const [managementUrl, setManagementUrl] = useState(item?.managementUrl ?? '')
    const [managementCredential, setManagementCredential] = useState('')
    const [clearCredential, setClearCredential] = useState(false)
    const [balanceCredential, setBalanceCredential] = useState('')
    const [clearBalanceCredential, setClearBalanceCredential] = useState(false)
    const [models, setModels] = useState((item?.models ?? []).join('\n'))
    const [modelLimit, setModelLimit] = useState(50)
    const [localModelLimit, setLocalModelLimit] = useState(50)
    const [enabled, setEnabled] = useState(item?.enabled ?? true)
    const [pending, setPending] = useState(false)
    const managedChoice = !item && provider === 'managed-proxy'
    const localChoice = provider === 'local-service' && (!item || item.localInventory)
    const readLocalInventory = useCallback(signal => request('inventory', { signal, parameters: { service: 'local' } }), [])
    const availableLocalModels = useRevalidatedResource(localChoice && localGatewayEnabled && localSource ? readLocalInventory : null,
      30_000, { keepLastValue: true })
    const maySubmit = localChoice ? Boolean(localCanConfigure && localSettingsPhase === 'ready' && localRevision !== null &&
      (!localGatewayEnabled || localModels.trim() && localCapabilities.length)) :
      canSubmit && (!managedChoice || managedAvailable)
    const afterSave = useEditorSaveRequest(formRef, saveRef, maySubmit, pending)
    const [failed, setFailed] = useState(false)
    const [savedCredential, setSavedCredential] = useState('')
    const [savedBalanceCredential, setSavedBalanceCredential] = useState('')
    const [revealFailed, setRevealFailed] = useState(false)
    const revealRequest = useRef(null)
    const balanceRevealRequest = useRef(null)
    useEffect(() => () => { revealRequest.current?.abort(); balanceRevealRequest.current?.abort() }, [])
    const signature = JSON.stringify({ name, baseUrl, credential, provider, selectedCapabilities, modelCapabilities,
      managementUrl, managementCredential, clearCredential, balanceCredential, clearBalanceCredential, models, enabled, localProvider, localPort, localEnabled,
      localGatewayEnabled, localModels, localCapabilities, localModelCapabilities })
    const initial = useRef(signature)
    useEffect(() => {
      if (!localSettings || localBaseline.current) return
      localBaseline.current = localSettings
      setLocalRevision(localSettings.revision)
      if (localEdited.current) return
      const port = String(localSettings.port)
      setLocalProvider(localSettings.provider); setLocalPort(port)
      setLocalGatewayEnabled(localSettings.gatewayEnabled); setLocalModels(localSettings.models.join('\n'))
      setLocalCapabilities(localSettings.capabilities); setLocalModelCapabilities(localSettings.modelCapabilities)
      const value = JSON.parse(initial.current)
      value.localProvider = localSettings.provider; value.localPort = port
      value.localGatewayEnabled = localSettings.gatewayEnabled; value.localModels = localSettings.models.join('\n')
      value.localCapabilities = localSettings.capabilities; value.localModelCapabilities = localSettings.modelCapabilities
      initial.current = JSON.stringify(value)
    }, [localSettings])
    useLayoutEffect(() => { onDirtyChange(signature !== initial.current) }, [signature, onDirtyChange])
    function reset() {
      const value = JSON.parse(initial.current)
      setName(value.name); setBaseUrl(value.baseUrl); setCredential(value.credential); setProvider(value.provider)
      setCapabilities(value.selectedCapabilities); setModelCapabilities(value.modelCapabilities)
      setManagementUrl(value.managementUrl); setManagementCredential(value.managementCredential); setClearCredential(value.clearCredential)
      setBalanceCredential(value.balanceCredential); setClearBalanceCredential(value.clearBalanceCredential)
      setModels(value.models); setEnabled(value.enabled); setLocalProvider(value.localProvider); setLocalPort(value.localPort)
      setLocalEnabled(value.localEnabled); setLocalGatewayEnabled(value.localGatewayEnabled); setLocalModels(value.localModels)
      setLocalCapabilities(value.localCapabilities); setLocalModelCapabilities(value.localModelCapabilities)
      localEdited.current = false; setFailed(false); setRevealFailed(false)
      revealRequest.current?.abort(); revealRequest.current = null; setSavedCredential('')
      balanceRevealRequest.current?.abort(); balanceRevealRequest.current = null; setSavedBalanceCredential('')
    }
    async function revealCredential() {
      if (savedCredential) { revealRequest.current?.abort(); revealRequest.current = null; setSavedCredential(''); return }
      if (!item?.id || revealRequest.current) return
      const controller = new AbortController(); revealRequest.current = controller; setRevealFailed(false)
      try {
        const result = await request('gateway/upstreams/' + encodeURIComponent(item.id) + '/credential/reveal', { method: 'POST', body: {}, signal: controller.signal })
        if (!controller.signal.aborted && typeof result.credential === 'string') setSavedCredential(result.credential)
      } catch { if (!controller.signal.aborted) setRevealFailed(true) }
      finally { if (revealRequest.current === controller) revealRequest.current = null }
    }
    async function revealBalanceCredential() {
      if (savedBalanceCredential) { balanceRevealRequest.current?.abort(); balanceRevealRequest.current = null; setSavedBalanceCredential(''); return }
      if (!item?.id || balanceRevealRequest.current) return
      const controller = new AbortController(); balanceRevealRequest.current = controller; setRevealFailed(false)
      try {
        const result = await request('gateway/upstreams/' + encodeURIComponent(item.id) + '/balance-credential/reveal', { method: 'POST', body: {}, signal: controller.signal })
        if (!controller.signal.aborted && typeof result.credential === 'string') setSavedBalanceCredential(result.credential)
      } catch { if (!controller.signal.aborted) setRevealFailed(true) }
      finally { if (balanceRevealRequest.current === controller) balanceRevealRequest.current = null }
    }
    async function submit(event) {
      event.preventDefault()
      if (pending || !maySubmit) return
      let body = {}
      if (localChoice) {
        const modelIds = [...new Set(localModels.split(/[\n,]/).map(value => value.trim()).filter(Boolean))]
        const overrides = Object.fromEntries(Object.entries(localModelCapabilities).filter(([id]) => modelIds.includes(id))
          .map(([id, values]) => [id, values.filter(value => localCapabilities.includes(value))]))
        body = { provider: localProvider, port: Number(localPort), enabled: localEnabled, revision: localBaseline.current.revision,
          gatewayEnabled: localGatewayEnabled, models: modelIds, capabilities: localCapabilities, modelCapabilities: overrides }
      } else if (!managedChoice) {
        const modelIds = [...new Set(models.split(/[\n,]/).map(value => value.trim()).filter(Boolean))]
        const overrides = Object.fromEntries(Object.entries(modelCapabilities).filter(([id]) => modelIds.includes(id))
          .map(([id, values]) => [id, values.filter(value => selectedCapabilities.includes(value))]))
        const storedName = item?.managed && item.name === '本机订阅代理' && name === initialName.current ? item.name : name.trim()
        body = { name: storedName, baseUrl: baseUrl.trim(), models: modelIds, modelCapabilities: overrides,
          enabled, provider, capabilities: selectedCapabilities, ...(provider === 'cli-proxy' && { managementUrl: managementUrl.trim() }) }
        if (!item || clearCredential || credential) body.credential = clearCredential ? '' : credential
        if (provider === 'cli-proxy' && (!item || managementCredential)) body.managementCredential = managementCredential
        if (providerBrand({ provider, baseUrl: baseUrl.trim() }) === 'openrouter' && (clearBalanceCredential || balanceCredential))
          body.balanceCredential = clearBalanceCredential ? '' : balanceCredential
      }
      setPending(true); onPendingChange(true); setFailed(false)
      try {
        const path = localChoice ? 'local-settings' : managedChoice ? 'gateway/managed-proxy' : 'gateway/upstreams' + (item ? '/' + encodeURIComponent(item.id) : '')
        const result = await request(path, { method: localChoice || item ? 'PUT' : 'POST', body })
        const action = afterSave.current; afterSave.current = null
        const settings = result.settings
        const saved = localChoice && settings?.enabled ? { id: 'inventory:local', name: t('local'), localInventory: true,
          localServiceId: 'local', localProvider: settings.provider, localPort: settings.port, provider: settings.provider,
          enabled: true, models: [], clientEndpoint: 'http://127.0.0.1:' + settings.port + '/v1' } : result.upstream
        setCredential(''); setSavedCredential(''); setBalanceCredential(''); setSavedBalanceCredential(''); onDirtyChange(false); onSaved(saved, { local: localChoice, enabled: settings?.enabled }); action?.()
      } catch (error) { afterSave.current?.onFailure?.(); afterSave.current = null; setFailed(localChoice && error?.code === 'conflict' ? 'gatewayLocalConflict' : managedChoice && error?.code === 'managed_proxy_recovery_required' ? 'gatewayManagedRecoveryRequired' : true) }
      finally { setPending(false); onPendingChange(false) }
    }
    return <form id={formId} ref={formRef} className="gateway-editor-page" onSubmit={submit}>
      <EditorToolbar formId={formId} pending={pending} canSubmit={maySubmit} dirty={signature !== initial.current} onClose={onClose} onReset={reset} t={t} />
      <div className="gateway-editor-scroll" tabIndex={0}><div className="gateway-form">
          <label><span><Server size={16} aria-hidden="true" />{t('gatewayProvider')}</span>
            <Select icon={Server} aria-label={t('gatewayProvider')} value={provider} disabled={pending || item?.managed || item?.localInventory} onChange={event => {
              const next = event.target.value
              setFailed(false)
              if (next === 'managed-proxy' || next === 'local-service') { setProvider(next); return }
              setProvider(next); setCapabilities(next === 'anthropic' ? ['messages'] : next === 'gemini' ? ['gemini'] : next === 'fish-audio' ? ['audio'] : next === 'pixai' ? ['images'] : ['chat']); setModelCapabilities({})
              if (next === 'fish-audio' && (!baseUrl.trim() || baseUrl.trim() === 'https://api.pixai.art/v2')) setBaseUrl('https://api.fish.audio/v1')
              if (next === 'pixai' && (!baseUrl.trim() || baseUrl.trim() === 'https://api.fish.audio/v1')) setBaseUrl('https://api.pixai.art/v2')
            }}><option value="openai-compatible">{t('gatewayCompatible')}</option><option value="anthropic">{t('gatewayAnthropic')}</option>
              <option value="gemini">{t('gatewayGemini')}</option>
              <option value="fish-audio">{t('gatewayFish')}</option>
              <option value="pixai">{t('gatewayPixai')}</option>
              <option value="cli-proxy">{t('gatewayProxy')}</option>
              {(!item || item.localInventory) && <option value="local-service">{t('gatewayLocalType')}</option>}
              {!item && managedAvailable && <option value="managed-proxy">{t('gatewayManagedType')}</option>}</Select></label>
          {managedChoice ? <div className="gateway-managed-intro">
            <p>{t('gatewayManagedIntro')}</p><p>{t('gatewayManagedSetup')}</p>
            {managedSource && <p>{t(managedSource.enabled ? 'gatewayManagedRunning' : 'gatewayManagedExisting')}</p>}
          </div> : localChoice ? <>
          <div className="gateway-managed-intro"><p>{t('gatewayLocalHint')}</p>{localSource && !item && <p>{t('gatewayLocalExisting')}</p>}</div>
          <label><span><LocalIcon size={16} aria-hidden="true" />{t('gatewayLocalProvider')}</span>
            <Select icon={LocalIcon} aria-label={t('gatewayLocalProvider')} value={localProvider} disabled={pending}
              onChange={event => { localEdited.current = true; setLocalProvider(event.target.value) }}>
              <option value="ollama">{t('providerOllama')}</option><option value="openai-compatible">{t('providerCompatible')}</option>
            </Select></label>
          <label><span><Server size={16} aria-hidden="true" />{t('gatewayLocalPort')}</span>
            <input type="number" inputMode="numeric" min="1" max="65535" step="1" required value={localPort} disabled={pending}
              onChange={event => { localEdited.current = true; setLocalPort(event.target.value) }} /></label>
          <label className="gateway-check"><input type="checkbox" checked={localEnabled} disabled={pending}
            onChange={event => { localEdited.current = true; setLocalEnabled(event.target.checked) }} />{t('gatewayEnabled')}</label>
          <label className="gateway-check"><input type="checkbox" checked={localGatewayEnabled} disabled={pending}
            onChange={event => { localEdited.current = true; setLocalGatewayEnabled(event.target.checked) }} />{t('gatewayLocalGateway')}</label>
          {localGatewayEnabled && <>
            <div className="gateway-managed-intro"><p>{t('gatewayLocalGatewayHint')}</p></div>
            {localSource && availableLocalModels.state.value?.models?.length > 0 && <fieldset className="gateway-local-model-choices">
              <legend>{t('gatewayLocalAvailableModels')}</legend>
              {availableLocalModels.state.value.models.filter(model => typeof model.id === 'string' && model.id.length <= 256).map(model =>
                <label className="gateway-check" key={model.id}><input type="checkbox" disabled={pending}
                  checked={localModels.split(/[\n,]/).map(value => value.trim()).includes(model.id)} onChange={event => {
                    const checked = event.target.checked; localEdited.current = true
                    setLocalModels(previous => { const ids = [...new Set(previous.split(/[\n,]/).map(value => value.trim()).filter(Boolean))]
                      return (checked ? [...new Set([...ids, model.id])] : ids.filter(id => id !== model.id)).join('\n') })
                  }} />{model.id}</label>)}
            </fieldset>}
            {localSource && availableLocalModels.state.phase === 'unavailable' && <StatusMessage kind="error">{t('unavailable')}</StatusMessage>}
            <label><span><Layers size={16} aria-hidden="true" />{t('gatewayModels')}</span>
              <textarea rows={4} required value={localModels} disabled={pending} onChange={event => { localEdited.current = true; setLocalModels(event.target.value) }} /></label>
            <fieldset className="gateway-capabilities"><legend><Layers size={16} aria-hidden="true" />{t('gatewayCapabilities')}</legend>
              {['chat', 'responses', 'embeddings'].map(capability => <label className="gateway-check" key={capability}>
                <input type="checkbox" checked={localCapabilities.includes(capability)} disabled={pending} onChange={event => {
                  const checked = event.target.checked; localEdited.current = true
                  setLocalCapabilities(previous => checked ? [...previous, capability] : previous.filter(value => value !== capability))
                }} />{t(({ chat: 'gatewayCapChat', responses: 'gatewayCapResponses', embeddings: 'gatewayCapEmbeddings' })[capability])}</label>)}
            </fieldset>
            {localCapabilities.length > 0 && localModels.trim() && <details className="gateway-model-capabilities">
              <summary><Layers size={16} aria-hidden="true" />{t('gatewayModelCapabilities')}<ChevronDown className="gateway-group-chevron" size={16} aria-hidden="true" /></summary>
              {[...new Set(localModels.split(/[\n,]/).map(value => value.trim()).filter(Boolean))].slice(0, localModelLimit).map(model => <fieldset key={model}>
                <legend>{model}</legend>{localCapabilities.map(capability => <label className="gateway-check" key={capability}>
                  <input type="checkbox" checked={(Object.hasOwn(localModelCapabilities, model) ? localModelCapabilities[model] : localCapabilities).includes(capability)}
                    disabled={pending} onChange={event => { const checked = event.target.checked; localEdited.current = true
                      setLocalModelCapabilities(previous => { const current = Object.hasOwn(previous, model) ? previous[model] : localCapabilities
                        return { ...previous, [model]: checked ? [...new Set([...current, capability])] : current.filter(value => value !== capability) } }) }} />
                  {t(({ chat: 'gatewayCapChat', responses: 'gatewayCapResponses', embeddings: 'gatewayCapEmbeddings' })[capability])}</label>)}
              </fieldset>)}
              {new Set(localModels.split(/[\n,]/).map(value => value.trim()).filter(Boolean)).size > localModelLimit &&
                <Button type="button" variant="ghost" onClick={() => setLocalModelLimit(value => value + 50)}>{t('gatewayShowMoreModels')}</Button>}
            </details>}
            {(!localModels.trim() || !localCapabilities.length) && <p className="gateway-detail-hint">{t('gatewayLocalGatewayRequired')}</p>}
          </>}
          {localSettingsPhase === 'loading' && <StatusMessage kind="info">{t('gatewayLoading')}</StatusMessage>}
          {localSettingsPhase === 'unavailable' && <StatusMessage kind="error">{t('gatewayLocalConfigUnavailable')}</StatusMessage>}
          </> : <>
          <label><span><Pencil size={16} aria-hidden="true" />{t('gatewayName')}</span><input required maxLength={100} value={name} onChange={event => setName(event.target.value)} /></label>
          <div className="gateway-field"><div className="gateway-field-heading"><label htmlFor={baseUrlId}><Globe size={16} aria-hidden="true" />{t('gatewayBaseUrl')}</label>
            <FieldHelp label={t('gatewayBaseUrl')} text={t(provider === 'fish-audio' ? 'gatewayFishHint' : provider === 'pixai' ? 'gatewayPixaiHint' : 'gatewayBaseUrlHint')} t={t} /></div>
            <input id={baseUrlId} type="url" required disabled={item?.managed} value={baseUrl} onChange={event => setBaseUrl(event.target.value)} placeholder="https://api.example.com/v1" /></div>
          {!item?.managed && <div className="gateway-field"><div className="gateway-field-heading"><label htmlFor={credentialId}><KeyRound size={16} aria-hidden="true" />{t('gatewayCredential')}</label>
            <FieldHelp label={t('gatewayCredential')} text={t('gatewayCredentialHint') + (item?.hasCredential ? ' ' + t('gatewayCredentialKeep') : '')} t={t} />
            {item?.hasCredential && <div className="gateway-field-actions">
              <Button type="button" size="icon" variant="ghost" disabled={pending || clearCredential} onClick={revealCredential}
                aria-label={t(savedCredential ? 'gatewayHideSavedCredential' : 'gatewayShowSavedCredential')} title={t(savedCredential ? 'gatewayHideSavedCredential' : 'gatewayShowSavedCredential')}>
                {savedCredential ? <EyeOff size={16} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}</Button>
              <Button type="button" size="icon" variant="ghost" disabled={pending} onClick={() => { setClearCredential(value => !value); revealRequest.current?.abort(); revealRequest.current = null; setSavedCredential('') }}
                aria-label={t(clearCredential ? 'gatewayUndoClear' : 'gatewayClearCredential')} title={t(clearCredential ? 'gatewayUndoClear' : 'gatewayClearCredential')}>
                {clearCredential ? <RotateCcw size={16} aria-hidden="true" /> : <Trash size={16} aria-hidden="true" />}</Button>
            </div>}</div>
            <input id={credentialId} type="password" autoComplete="new-password" value={credential} disabled={clearCredential} onChange={event => setCredential(event.target.value)} />
            {savedCredential && <input type="text" autoComplete="off" readOnly aria-label={t('gatewaySavedCredential')} value={savedCredential} />}
            {clearCredential && <small>{t('gatewayClearCredential')}</small>}
            {revealFailed && <StatusMessage kind="error">{t('gatewayRevealFailed')}</StatusMessage>}</div>}
          <fieldset className="gateway-capabilities"><legend><Layers size={16} aria-hidden="true" />{t('gatewayCapabilities')}</legend>
            {[
              ['chat', 'gatewayCapChat'], ['responses', 'gatewayCapResponses'], ['messages', 'gatewayCapMessages'],
              ['gemini', 'gatewayCapGemini'], ['images', 'gatewayCapImages'], ['videos', 'gatewayCapVideos'], ['audio', 'gatewayCapAudio'], ['embeddings', 'gatewayCapEmbeddings'],
            ].filter(([value]) => provider === 'anthropic' ? value === 'messages' : provider === 'gemini' ? value === 'gemini' : provider === 'fish-audio' ? value === 'audio' : provider === 'pixai' ? ['images', 'videos'].includes(value) : true).map(([value, label]) =>
              <label className="gateway-check" key={value}><input type="checkbox" checked={selectedCapabilities.includes(value)}
                onChange={event => setCapabilities(previous => event.target.checked ? [...previous, value] : previous.filter(entry => entry !== value))} />{t(label)}</label>)}
          </fieldset>
          {provider === 'cli-proxy' && !item?.managed && <>
            <label><span><Globe size={16} aria-hidden="true" />{t('gatewayManagementUrl')}</span><input type="url" value={managementUrl}
              onChange={event => setManagementUrl(event.target.value)} placeholder="http://127.0.0.1:8317/v8/management" /></label>
            <div className="gateway-field"><div className="gateway-field-heading"><label htmlFor={managementKeyId}><KeyRound size={16} aria-hidden="true" />{t('gatewayManagementKey')}</label>
              {item?.hasManagementCredential && <FieldHelp label={t('gatewayManagementKey')} text={t('gatewayCredentialKeep')} t={t} />}</div>
              <input id={managementKeyId} type="password" autoComplete="new-password" value={managementCredential} onChange={event => setManagementCredential(event.target.value)} /></div>
          </>}
          {providerBrand({ provider, baseUrl: baseUrl.trim() }) === 'openrouter' && !item?.managed &&
            <div className="gateway-field"><div className="gateway-field-heading"><label htmlFor={balanceKeyId}><KeyRound size={16} aria-hidden="true" />{t('gatewayBalanceManagementKey')}</label>
              <FieldHelp label={t('gatewayBalanceManagementKey')} text={t('gatewayBalanceManagementHint')} t={t} />
              {item?.hasBalanceCredential && <div className="gateway-field-actions">
                <Button type="button" size="icon" variant="ghost" disabled={pending || clearBalanceCredential} onClick={revealBalanceCredential}
                  aria-label={t(savedBalanceCredential ? 'gatewayHideSavedCredential' : 'gatewayShowSavedCredential')} title={t(savedBalanceCredential ? 'gatewayHideSavedCredential' : 'gatewayShowSavedCredential')}>
                  {savedBalanceCredential ? <EyeOff size={16} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}</Button>
                <Button type="button" size="icon" variant="ghost" disabled={pending}
                onClick={() => { setClearBalanceCredential(value => !value); balanceRevealRequest.current?.abort(); balanceRevealRequest.current = null; setSavedBalanceCredential('') }} aria-label={t(clearBalanceCredential ? 'gatewayUndoClear' : 'gatewayClearCredential')}
                title={t(clearBalanceCredential ? 'gatewayUndoClear' : 'gatewayClearCredential')}>
                {clearBalanceCredential ? <RotateCcw size={16} aria-hidden="true" /> : <Trash size={16} aria-hidden="true" />}</Button></div>}
            </div><input id={balanceKeyId} type="password" autoComplete="new-password" value={balanceCredential} disabled={clearBalanceCredential}
              onChange={event => setBalanceCredential(event.target.value)} />
              {savedBalanceCredential && <input type="text" autoComplete="off" readOnly aria-label={t('gatewaySavedCredential')} value={savedBalanceCredential} />}
              {clearBalanceCredential && <small>{t('gatewayClearCredential')}</small>}{revealFailed && <StatusMessage kind="error">{t('gatewayRevealFailed')}</StatusMessage>}</div>}
          <div className="gateway-field"><div className="gateway-field-heading"><label htmlFor={modelsId}><Layers size={16} aria-hidden="true" />{t('gatewayModels')}</label>
            {!item?.managed && <FieldHelp label={t('gatewayModels')} text={t('gatewayModelsHint')} t={t} />}</div>
            <textarea id={modelsId} rows={5} value={models} disabled={item?.managed} onChange={event => setModels(event.target.value)} /></div>
          {selectedCapabilities.length > 1 && models.trim() && <details className="gateway-model-capabilities">
            <summary><Layers size={16} aria-hidden="true" />{t('gatewayModelCapabilities')}<ChevronDown className="gateway-group-chevron" size={16} aria-hidden="true" /></summary>
            {[...new Set(models.split(/[\n,]/).map(value => value.trim()).filter(Boolean))].slice(0, modelLimit).map(model => <fieldset key={model}>
              <legend>{model}</legend>{[
                ['chat', 'gatewayCapChat'], ['responses', 'gatewayCapResponses'], ['messages', 'gatewayCapMessages'], ['gemini', 'gatewayCapGemini'],
                ['images', 'gatewayCapImages'], ['videos', 'gatewayCapVideos'], ['audio', 'gatewayCapAudio'], ['embeddings', 'gatewayCapEmbeddings'],
              ].filter(([value]) => selectedCapabilities.includes(value)).map(([value, label]) => <label className="gateway-check" key={value}>
                <input type="checkbox" checked={(Object.hasOwn(modelCapabilities, model) ? modelCapabilities[model] : selectedCapabilities).includes(value)} onChange={event => {
                  const checked = event.target.checked
                  setModelCapabilities(previous => {
                    const current = Object.hasOwn(previous, model) ? previous[model] : selectedCapabilities
                    return { ...previous, [model]: checked ? [...new Set([...current, value])] : current.filter(entry => entry !== value) }
                  })
                }} />{t(label)}</label>)}
            </fieldset>)}
            {new Set(models.split(/[\n,]/).map(value => value.trim()).filter(Boolean)).size > modelLimit &&
              <Button type="button" variant="ghost" onClick={() => setModelLimit(value => value + 50)}>{t('gatewayShowMoreModels')}</Button>}
          </details>}
          {!item?.managed && <label className="gateway-check"><input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)} />{t('gatewayEnabled')}</label>}
          </>}
          {pending && managedChoice && <StatusMessage kind="info">{t('gatewayManagedPreparing')}</StatusMessage>}
          {failed && <StatusMessage kind="error">{t(typeof failed === 'string' ? failed : managedChoice ? 'gatewayManagedFailed' : 'gatewayWriteFailed')}</StatusMessage>}
      </div></div>
    </form>
  }

  function SubscriptionDialog({ source, onClose, t }) {
    const [provider, setProvider] = useState('codex')
    const [callbackMode, setCallbackMode] = useState(() => defaultSubscriptionMode(typeof window === 'undefined' ? '' : window.location.hostname))
    const [session, setSession] = useState(null)
    const [status, setStatus] = useState('')
    const [callback, setCallback] = useState('')
    const [pending, setPending] = useState(false)
    useSubscriptionCancellation(React, source.id, session, status, request)
    useEffect(() => {
      if (!session?.id || status === 'ok' || status === 'error') return
      let stopped = false
      let timer
      async function poll() {
        try {
          const result = await request(`gateway/subscriptions/${source.id}/status/${session.id}`)
          if (stopped) return
          setStatus(result.status)
          if (result.status === 'wait') timer = setTimeout(poll, 2500)
        } catch { if (!stopped) setStatus('error') }
      }
      timer = setTimeout(poll, 1000)
      return () => { stopped = true; clearTimeout(timer) }
    }, [source.id, session?.id, status])
    async function start() {
      if (pending) return
      setPending(true); setStatus('')
      try {
        const result = await request(`gateway/subscriptions/${source.id}/start`, { method: 'POST', body: { provider,
          ...(source.managed && ['codex', 'claude', 'antigravity', 'devin'].includes(provider) && { mode: callbackMode }) } })
        setSession(result); setStatus('wait')
      } catch { setStatus('error') } finally { setPending(false) }
    }
    async function submit(event) {
      event.preventDefault()
      if (pending || !session) return
      setPending(true)
      try {
        await request(`gateway/subscriptions/${source.id}/callback/${session.id}`, { method: 'POST', body: { redirectUrl: callback.trim() } })
        setCallback(''); setStatus('wait')
      } catch { setStatus('error') } finally { setPending(false) }
    }
    return <Dialog open onOpenChange={open => { if (!open && !pending) onClose() }}>
      <DialogPanel side="right" mobile="fullscreen" title={t('gatewaySubscription')} icon={<KeyRound size={19} aria-hidden="true" />}
        closeLabel={t('close')} closeDisabled={pending}>
        <div className="gateway-form">
          <label><span><Server size={16} aria-hidden="true" />{t('gatewaySubscriptionProvider')}</span>
            <Select icon={Server} aria-label={t('gatewaySubscriptionProvider')} value={provider} disabled={Boolean(session)} onChange={event => setProvider(event.target.value)}>
              <option value="codex">Codex</option><option value="claude">Claude Code</option><option value="antigravity">Antigravity</option>
              <option value="kimi">Kimi</option><option value="xai">xAI</option><option value="devin">Devin</option><option value="meta">Meta</option>
            </Select></label>
          {source.managed && ['codex', 'claude', 'antigravity', 'devin'].includes(provider) && <label>
            <span><Globe size={16} aria-hidden="true" />{t('fishMcpMode')}</span>
            <Select icon={Globe} aria-label={t('fishMcpMode')} value={callbackMode} disabled={Boolean(session) || pending} onChange={event => setCallbackMode(event.target.value)}>
              <option value="automatic">{t('fishMcpAutomatic')}</option><option value="manual">{t('fishMcpManual')}</option>
            </Select>
          </label>}
          {!session && <Button type="button" onClick={start} disabled={pending}><KeyRound size={16} aria-hidden="true" />{t('gatewaySubscription')}</Button>}
          {session && <><Button asChild variant="outline"><a href={session.url} target="_blank" rel="noopener noreferrer">
            <Globe size={16} aria-hidden="true" />{t('gatewayAuthorize')}</a></Button>
            {session.userCode && <p><strong>{t('gatewayDeviceCode')}:</strong> {session.userCode}</p>}
            {status !== 'ok' && <form className="gateway-form" onSubmit={submit}>
              <label><span><Globe size={16} aria-hidden="true" />{t('gatewayCallback')}</span>
                <input type="url" value={callback} onChange={event => setCallback(event.target.value)} />
                <small>{t('gatewayCallbackHint')}</small></label>
              <Button type="submit" disabled={pending || !callback.trim()}>{t('gatewaySubmitCallback')}</Button>
            </form>}
          </>}
          {status && <StatusMessage kind={status === 'error' ? 'error' : 'info'}>
            {t(status === 'ok' ? 'gatewayAuthorized' : status === 'error' ? 'gatewayAuthFailed' : 'gatewayWaiting')}
          </StatusMessage>}
        </div>
      </DialogPanel>
    </Dialog>
  }

  function FishMcpDialog({ source, onClose, onConnected, automaticAvailable, t }) {
    const canAuto = automaticAvailable === true
    const [mode, setMode] = useState(canAuto ? 'automatic' : 'manual')
    const [session, setSession] = useState(null)
    const [status, setStatus] = useState('')
    const [callback, setCallback] = useState('')
    const [pending, setPending] = useState(false)
    useEffect(() => {
      if (!session?.flowId || session.mode !== 'automatic' || status !== 'wait') return
      let stopped = false, timer
      async function poll() {
        try {
          const result = await request('gateway/fish-mcp/authorize/finish', { method: 'POST', body: { flowId: session.flowId } })
          if (stopped) return
          if (result.status === 'connected') { setStatus('ok'); onConnected() }
          else if (result.status === 'denied') setStatus('denied')
          else timer = setTimeout(poll, 2500)
        } catch { if (!stopped) setStatus('error') }
      }
      timer = setTimeout(poll, 1500)
      return () => { stopped = true; clearTimeout(timer) }
    }, [session?.flowId, session?.mode, status])
    async function start() {
      if (pending) return
      setPending(true); setStatus('')
      try {
        const value = await request('gateway/fish-mcp/authorize/' + (mode === 'manual' ? 'manual' : 'start'), {
          method: 'POST', body: { mode, ...(source && { sourceId: source.id }) },
        })
        setSession(value); setStatus('wait')
      } catch { setStatus('error') } finally { setPending(false) }
    }
    async function submit(event) {
      event.preventDefault()
      if (pending || !session || !callback.trim()) return
      setPending(true)
      try {
        const result = await request('gateway/fish-mcp/authorize/finish-manual', {
          method: 'POST', body: { flowId: session.flowId, callbackUrl: callback.trim() },
        })
        setCallback('')
        if (result.status === 'connected') { setStatus('ok'); onConnected() }
        else if (result.status === 'denied') setStatus('denied')
        else setStatus('wait')
      } catch { setStatus('error') } finally { setPending(false) }
    }
    return <Dialog open onOpenChange={open => { if (!open && !pending) onClose() }}>
      <DialogPanel side="right" mobile="fullscreen" title={t(source ? 'fishMcpReconnect' : 'fishMcpConnect')}
        icon={<KeyRound size={19} aria-hidden="true" />} closeLabel={t('close')} closeDisabled={pending}>
        <div className="gateway-form">
          <p>{t('fishMcpInfo')}</p>
          {!session && <><label><span><Globe size={16} aria-hidden="true" />{t('fishMcpMode')}</span>
            <Select icon={Globe} aria-label={t('fishMcpMode')} value={mode} onChange={event => setMode(event.target.value)}>
              <option value="automatic" disabled={!canAuto}>{t('fishMcpAutomatic')}</option>
              <option value="manual">{t('fishMcpManual')}</option>
            </Select></label>
            <Button type="button" onClick={start} disabled={pending}><KeyRound size={16} aria-hidden="true" />{t('fishMcpConnect')}</Button></>}
          {session && status !== 'ok' && <><Button asChild variant="outline"><a href={session.authorizationUrl} target="_blank" rel="noopener noreferrer">
            <Globe size={16} aria-hidden="true" />{t('fishMcpOpen')}</a></Button>
            {session.mode === 'manual' && <form className="gateway-form" onSubmit={submit}>
              <label><span><Globe size={16} aria-hidden="true" />{t('gatewayCallback')}</span>
                <input type="password" autoComplete="off" value={callback} onChange={event => setCallback(event.target.value)} />
                <small>{t('fishMcpManualHint')}</small></label>
              <Button type="submit" disabled={pending || !callback.trim()}>{t('gatewaySubmitCallback')}</Button>
            </form>}
            {status === 'error' && session.mode === 'automatic' && <Button type="button" variant="outline" onClick={() => setStatus('wait')}>{t('gatewayRetry')}</Button>}
            {status === 'denied' && <Button type="button" variant="outline" onClick={() => { setSession(null); setStatus('') }}>{t('gatewayRetry')}</Button>}
          </>}
          {status && <StatusMessage kind={status === 'error' || status === 'denied' ? 'error' : 'info'}>
            {t(status === 'ok' ? 'fishMcpConnected' : status === 'error' || status === 'denied' ? 'gatewayAuthFailed' : 'gatewayWaiting')}
          </StatusMessage>}
        </div>
      </DialogPanel>
    </Dialog>
  }

  function GatewayActions({ item, onEdit, onDelete, onConnect, onStop, onEnable, actions = [], deleteLabel, deleteDetail,
    type, t, open, setOpen, className }) {
    const [pending, setPending] = useState(false)
    const [failed, setFailed] = useState(false)
    const itemName = item.managed ? upstreamName(item, t) : item.name ?? item.userId
    async function remove() {
      if (pending) return false
      setPending(true); setFailed(false)
      try { await onDelete(item); return true } catch { setFailed(true); return false } finally { setPending(false) }
    }
    async function stop() {
      if (pending) return false
      setPending(true); setFailed(false)
      try { await onStop(item); return true } catch { setFailed(true); return false } finally { setPending(false) }
    }
    const interactive = Boolean(onEdit || onDelete || onConnect || onStop || onEnable || actions.length)
    if (!interactive) return null
    return <div className={className}>
      {onEdit && <Button type="button" size="icon" variant="ghost" className="gateway-row-edit"
        aria-label={t('gatewayEdit') + ' · ' + itemName} title={t('gatewayEdit')}
        disabled={pending} onClick={() => onEdit(item)}><Pencil size={17} aria-hidden="true" /></Button>}
      {actions.filter(action => action.primary).map(action => <Button key={action.label} type="button" size="icon" variant="ghost"
        className="gateway-row-edit" aria-label={action.label + ' · ' + (item.label ?? itemName)}
        title={action.label} disabled={pending || action.disabled} onClick={() => action.run(item)}>
        <action.icon size={17} aria-hidden="true" />
      </Button>)}
      <Popover open={open} onOpenChange={setOpen}><PopoverTrigger asChild><Button type="button" size="icon" variant="ghost" className="gateway-row-more"
        aria-label={t('gatewayMore') + ' · ' + itemName} title={t('gatewayMore')}><span aria-hidden="true">•••</span></Button></PopoverTrigger>
      <PopoverContent align="end" className="gateway-menu">{onEdit && <Button type="button" variant="ghost" onClick={() => { setOpen(false); onEdit(item) }}>
        <Pencil size={16} aria-hidden="true" />{t('gatewayEdit')}</Button>}
        {onConnect && <Button type="button" variant="ghost" onClick={() => { setOpen(false); onConnect(item) }}>
          <KeyRound size={16} aria-hidden="true" />{t('gatewaySubscription')}</Button>}
        {onEnable && <Button type="button" variant="ghost" onClick={() => { setOpen(false); onEnable(item) }}>
          <Server size={16} aria-hidden="true" />{t('gatewayManagedEnable')}</Button>}
        {actions.map(action => action.href ? <Button asChild variant="ghost" key={action.label}>
          <a href={action.href} target="_blank" rel="noopener noreferrer" onClick={() => setOpen(false)}>
            <action.icon size={16} aria-hidden="true" />{action.label}</a></Button> :
          <Button type="button" variant="ghost" key={action.label} disabled={action.disabled}
            onClick={() => { setOpen(false); action.run(item) }}><action.icon size={16} aria-hidden="true" />{action.label}</Button>)}
        {onStop && <ConfirmAction label={t('gatewayManagedDisable')} triggerIcon={<Server size={16} aria-hidden="true" />}
          triggerVariant="ghost" confirmVariant="destructive" confirmLabel={t('gatewayManagedDisable')} cancelLabel={t('gatewayCancel')}
          closeLabel={t('close')} detail={t('gatewayManagedDisableDetail')} pending={pending}
          error={failed && t('gatewayWriteFailed')} onConfirm={stop} />}
        {onDelete && <ConfirmAction label={deleteLabel ?? t(type === 'upstream' ? 'gatewayDeleteUpstream' : 'gatewayDeleteKey')}
          triggerIcon={<Trash size={16} aria-hidden="true" />} triggerVariant="ghost" confirmVariant="destructive"
          confirmLabel={deleteLabel ?? t(type === 'upstream' ? 'gatewayDelete' : 'gatewayRevoke')} cancelLabel={t('gatewayCancel')} closeLabel={t('close')}
          detail={deleteDetail ?? t(type === 'upstream' ? 'gatewayDeleteUpstreamDetail' : 'gatewayDeleteKeyDetail')} pending={pending}
          error={failed && t('gatewayWriteFailed')} onConfirm={remove} />}
      </PopoverContent></Popover></div>
  }

  function GatewayRow({ item, onEdit, onDelete, onConnect, onStop, onEnable, actions = [], deleteLabel, deleteDetail, type, t, card = false, detail = false, children }) {
    const [open, setOpen] = useState(false)
    const press = useRef(null)
    const suppressed = useRef(false)
    function clearPress() { clearTimeout(press.current?.timer); press.current = null }
    useEffect(() => clearPress, [])
    const interactive = Boolean(onEdit || onDelete || onConnect || onStop || onEnable || actions.length)
    return <li className={detail ? 'gateway-detail-item' : card ? 'gateway-list-item gateway-card' : 'gateway-list-item'}
      data-resource-id={item.id ?? item.userId ?? undefined} data-actions-open={card && open ? 'true' : undefined}
      onContextMenu={event => { if (interactive) { event.preventDefault(); clearPress(); setOpen(true) } }}
      onKeyDown={event => { if (interactive && (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10')) { event.preventDefault(); setOpen(true) } }}
      onPointerDown={event => {
        const target = event.target.closest('button, a, input, select, textarea, summary, [role="button"]')
        if (!interactive || event.pointerType !== 'touch' || target && !target.classList.contains('gateway-upstream-link')) return
        clearPress(); suppressed.current = false
        const start = { x: event.clientX, y: event.clientY }
        start.timer = setTimeout(() => { suppressed.current = true; setOpen(true); press.current = null }, 550)
        press.current = start
      }} onPointerMove={event => { if (press.current && Math.hypot(event.clientX - press.current.x, event.clientY - press.current.y) > 10) clearPress() }}
      onPointerUp={clearPress} onPointerCancel={clearPress} onClickCapture={event => {
        if (suppressed.current) { event.preventDefault(); event.stopPropagation(); suppressed.current = false }
      }}>
      {card ? <div className="gateway-card-body">{children}</div> : children}
      <GatewayActions item={item} onEdit={onEdit} onDelete={onDelete} onConnect={onConnect} onStop={onStop} onEnable={onEnable}
        actions={actions} deleteLabel={deleteLabel} deleteDetail={deleteDetail} type={type} t={t} open={open} setOpen={setOpen}
        className={detail ? 'gateway-detail-actions' : card ? 'gateway-card-actions cordiss-card-actions' : 'gateway-row-actions'} />
    </li>
  }

  const categoryLabels = { text: 'modelCategoryText', image: 'modelCategoryImage', lora: 'gatewayDiscoveryLoras', video: 'modelCategoryVideo',
    speech: 'modelCategorySpeech', transcription: 'modelCategoryTranscription', audio: 'modelCategoryAudio',
    embedding: 'modelCategoryEmbedding', unclassified: 'modelCategoryUnclassified' }
  const categoryIcons = { text: icons.MessageSquare ?? Layers, image: icons.Image ?? Layers, lora: icons.Lora ?? Layers, video: icons.Video ?? Layers,
    speech: icons.Volume ?? Layers, transcription: icons.Mic ?? Layers, audio: icons.AudioLines ?? Layers,
    embedding: icons.Waypoints ?? Layers, unclassified: icons.CircleHelp ?? Layers }
  const priceLabels = { text: 'modelPriceText', input: 'modelPriceInput', characters: 'modelPriceCharacters',
    audioTokens: 'modelPriceAudioTokens', minutes: 'modelPriceMinutes', estimatedMinutes: 'modelPriceEstimatedMinutes',
    image: 'modelPriceImage', imageVariable: 'modelPriceImageVariable', fishWeb: 'modelPriceFishWeb',
    fishFree: 'modelPriceFishFree', fishApi: 'modelPriceFishApi', fishPromo: 'modelPriceFishPromo', fishMediaDefault: 'modelPriceFishMediaDefault',
    pixai: 'modelPricePixai', proxy: 'modelPriceProxy', unknown: 'modelPriceUnknown' }

  function BreadcrumbProviderIcon({ source, className, ...props }) {
    return <span {...props} className={['gateway-breadcrumb-provider', className].filter(Boolean).join(' ')}
      data-enabled={source.enabled ? 'true' : 'false'} data-warning={source.enabled && providerBrand(source) && !source.hasCredential ? 'true' : undefined}><ProviderMark source={source} />
      <span className="gateway-breadcrumb-status" /></span>
  }

  function ProviderAttribute({ icon: Icon, label, href }) {
    return <><span className="gateway-upstream-property-icon"><Icon size={20} aria-hidden="true" /></span>
      {href ? <a className="gateway-property-link" href={href} target="_blank" rel="noopener noreferrer">{label}</a> : <span>{label}</span>}</>
  }
  function ProviderIntroduction({ source, t }) {
    const description = t(providerDescriptionKey(source)), brand = providerBrand(source), links = providerLinks(source)
    const name = providerBrands[brand]?.label, index = name ? description.indexOf(name) : -1
    if (!links?.home) return description
    return index < 0 ? <a href={links.home} target="_blank" rel="noopener noreferrer">{description}</a> : <>
      {description.slice(0, index)}<a href={links.home} target="_blank" rel="noopener noreferrer">{name}</a>{description.slice(index + name.length)}</>
  }

  function ModelPrice({ source, id, now, t }) {
    const info = modelMetadata(source, id, now), price = info.price ?? { kind: 'unknown' }
    const label = t(priceLabels[price.kind] ?? 'modelPriceUnknown', price)
    const items = price.kind === 'text' ? [t('modelPriceTextInput', price), t('modelPriceTextOutput', price)] :
      price.kind === 'audioTokens' ? [t('modelPriceTextInput', price), t('modelPriceAudioOutput', price)] :
      price.kind === 'image' ? [t('modelPriceTextInput', { input: price.text }), t('modelPriceImageInput', price), t('modelPriceImageOutput', price)] :
      price.kind === 'fishPromo' ? [t('modelPricePromotion', price), t('modelPriceStandard', price)] :
      price.kind === 'deepseek' ? [t('modelPriceDeepseekOff', { input: price.offInput, output: price.offOutput }),
        t('modelPriceDeepseekPeak', { input: price.peakInput, output: price.peakOutput }),
        t('modelPriceDeepseekCache', { off: price.offCache, peak: price.peakCache })] :
      price.kind === 'go' ? [t('modelPriceGo', price), t('modelPriceGoNote')] :
      price.kind === 'router' ? [t('modelPriceRouterInput', price), t('modelPriceRouterOutput', price), t('modelPriceRouterNote')] : null
    const content = items ? <ul role="list" className="gateway-model-price-list">{items.map((item, index) => <li key={index}>{item}</li>)}</ul> : label
    return <div className="gateway-model-price">{info.url ? <a href={info.url} target="_blank" rel="noopener noreferrer"
      title={t('modelPriceReviewed', { date: info.reviewedAt ?? pricingReviewedAt })}>{content}</a> : content}</div>
  }

  function ModelIdentity({ source, id, name, details, qualified, writable, onChanged, t }) {
    const [open, setOpen] = useState(false), [editing, setEditing] = useState(false)
    const [draft, setDraft] = useState(source.modelDescriptions?.[id] ?? '')
    const [pending, setPending] = useState(false), [failed, setFailed] = useState(false)
    const original = source.modelDescriptions?.[id] ?? ''
    async function save(event) {
      event.preventDefault()
      if (pending) return
      setPending(true); setFailed(false)
      try {
        await request('gateway/upstreams/' + encodeURIComponent(source.id) + '/model-description', {
          method: 'POST', body: { model: id, description: draft },
        })
        setEditing(false); onChanged?.()
      } catch { setFailed(true) } finally { setPending(false) }
    }
    return <Popover open={open} onOpenChange={value => { if (!value && (pending || editing && draft !== original)) return; setOpen(value); if (!value) setEditing(false) }}>
      <PopoverTrigger asChild><button type="button" className="gateway-model-identity" title={id + '\n' + details}>
        <strong className="gateway-model-name">{name}</strong>{name !== id && <span className="gateway-model-description">{id}</span>}
        {details && <span className="gateway-model-description">{details}</span>}
        {qualified && <span className="gateway-model-description">{t('gatewayProviderModelId')}: {qualified}</span>}
      </button></PopoverTrigger><PopoverContent align="start" className="gateway-model-description-popover">
        <strong>{name}</strong>{name !== id && <p><code>{id}</code></p>}{!editing && details && <p>{details}</p>}
        {qualified && <p>{t('gatewayProviderModelId')}: <code>{qualified}</code><CopyControl value={qualified} label={t('gatewayProviderModelId')} t={t} /></p>}
        {writable && (editing ? <form className="gateway-model-description-editor" onSubmit={save}>
          <textarea aria-label={t('modelDescriptionColumn')} value={draft} maxLength={1000} rows={3} onChange={event => setDraft(event.target.value)} />
          <div><Button type="submit" size="icon" variant="ghost" disabled={pending} title={t('gatewaySave')} aria-label={t('gatewaySave')}><Save size={16} /></Button>
            <Button type="button" size="icon" variant="ghost" disabled={pending} title={t('gatewayCancel')} aria-label={t('gatewayCancel')}
              onClick={() => { setDraft(original); setEditing(false); setFailed(false) }}><X size={16} /></Button></div>
          {failed && <StatusMessage kind="error">{t('gatewayWriteFailed')}</StatusMessage>}
        </form> : <Button type="button" size="icon" variant="ghost" title={t('gatewayEdit')} aria-label={t('gatewayEdit') + ' · ' + name}
          onClick={() => { setDraft(original); setEditing(true) }}><Pencil size={16} /></Button>)}
      </PopoverContent>
    </Popover>
  }

  function ConfiguredModels({ source, category = 'all', duplicateModels, writable, onChanged, t, locale }) {
    const [priceNow, setPriceNow] = useState(() => Date.now())
    const [modelQuery, setModelQuery] = useState('')
    const [page, setPage] = useState(0)
    useEffect(() => { setPage(0); setModelQuery('') }, [source.id, category])
    // Search the provider catalog as well as the cached table. Results are
    // incorporated by the server using the same checks as the background sync.
    useEffect(() => {
      const keyword = modelQuery.trim()
      if (!writable || source.provider !== 'pixai' || !source.hasCredential || !keyword) return
      const controller = new AbortController()
      const timer = setTimeout(async () => {
        try {
          let offset = 0
          while (!controller.signal.aborted && offset <= 10000) {
            const result = await request('gateway/upstreams/' + encodeURIComponent(source.id) + '/discover', {
              method: 'POST', body: { kind: 'models', keyword, offset }, signal: controller.signal,
            })
            if (controller.signal.aborted) break
            onChanged?.()
            if (!result.hasMore) break
            offset += 20
            await new Promise(resolve => setTimeout(resolve, 300))
          }
        } catch { /* Keep the already synced results visible. */ }
      }, 600)
      return () => { clearTimeout(timer); controller.abort() }
    }, [source.id, source.provider, source.hasCredential, writable, modelQuery])
    useEffect(() => {
      const refresh = () => setPriceNow(Date.now())
      const next = nextPricingChange(priceNow)
      const timer = next === null ? null : setTimeout(refresh, Math.min(Math.max(1, next - Date.now()), 2_147_483_000))
      window.addEventListener('focus', refresh)
      document.addEventListener('visibilitychange', refresh)
      return () => { if (timer) clearTimeout(timer); window.removeEventListener('focus', refresh); document.removeEventListener('visibilitychange', refresh) }
    }, [priceNow])
    const availableGroups = useMemo(() => modelGroups(source), [source])
    const metadata = useMemo(() => new Map([...new Set(source.models ?? [])].map(id => [id, modelMetadata(source, id, priceNow)])), [source, priceNow])
    const needle = modelQuery.trim().toLocaleLowerCase(locale)
    const rows = useMemo(() => {
      const groups = category === 'all' ? availableGroups : availableGroups.filter(group => group.category === category)
      const included = new Set(groups.flatMap(group => group.ids))
      return [...metadata.keys()].filter(id => included.has(id) && (!needle || [id, metadata.get(id).name, source.modelNames?.[id]]
        .some(value => String(value ?? '').toLocaleLowerCase(locale).includes(needle)))).sort((left, right) => {
        const first = metadata.get(left).releaseDate
        const second = metadata.get(right).releaseDate
        return first && second ? second.localeCompare(first) : first ? -1 : second ? 1 : 0
      })
    }, [availableGroups, category, metadata, needle, source, locale])
    const pageSize = 100, pages = Math.max(1, Math.ceil(rows.length / pageSize)), currentPage = Math.min(page, pages - 1)
    const modalities = values => {
      const labels = { text: 'modelCategoryText', image: 'modelCategoryImage', audio: 'modelCategoryAudio',
        video: 'modelCategoryVideo', file: 'modelModalityFile', application: 'modelModalityFile', embeddings: 'modelCategoryEmbedding' }
      const kinds = [...new Set((Array.isArray(values) ? values : []).map(value => String(value).split('/')[0]))]
      return kinds.length ? kinds.map(kind => labels[kind] ? t(labels[kind]) : kind).join('、') : t('gatewayUnknown')
    }
    function description(info) {
      const localized = info.descriptionText?.[String(locale).startsWith('zh') ? 0 : 1]
      if (localized) return localized
      if (info.snapshot) {
        const args = { input: modalities(info.snapshot.input), output: modalities(info.snapshot.output),
          context: number(info.snapshot.context, locale) }
        const labels = { coding: 'modelFocusCoding', reasoning: 'modelFocusReasoning', agents: 'modelFocusAgents',
          multilingual: 'modelFocusMultilingual', vision: 'modelFocusVision', image: 'modelFocusImage', speech: 'modelFocusSpeech',
          transcription: 'modelFocusTranscription', embedding: 'modelFocusEmbedding', roleplay: 'modelFocusRoleplay', math: 'modelFocusMath' }
        const focus = (info.snapshot.focus ?? []).filter(value => labels[value]).map(value => t(labels[value])).join('、')
        return (focus ? t('modelSnapshotFocus', { focus }) + ' ' : '') + t(info.snapshot.context ? 'modelSnapshotDescription' : 'modelSnapshotNoContext', args)
      }
      return info.description ? t(info.description) : ''
    }
    return <section className="gateway-model-catalog" aria-label={t('gatewayConfiguredModels')}>
      {source.models?.length > 0 && <div className="gateway-model-search-bar"><label className="gateway-search gateway-model-search"><Search size={16} aria-hidden="true" />
        <span className="model-services-sr-only">{t('modelSearch')}</span><input type="search" value={modelQuery} placeholder={t('modelSearch')}
          onChange={event => { setModelQuery(event.target.value); setPage(0) }} /></label></div>}
      {!rows.length ? <p className="gateway-detail-hint">{t(needle ? 'gatewayNoMatches' : 'gatewayNoModels')}</p> :
          <ResourceTable rows={rows.slice(currentPage * pageSize, (currentPage + 1) * pageSize)} rowKey={id => id} columns={[
            { id: 'model', header: t('modelTab'), render: id => {
              const info = metadata.get(id)
              const details = source.modelDescriptions?.[id] ?? description(info)
              const name = info.name ?? source.modelNames?.[id] ?? id
              const qualified = duplicateModels?.has(id) ? `cordiss:${source.routingKey ?? source.id}:${id}` : null
              return <><span className="gateway-model-cell-label" aria-hidden="true">{t('modelTab')}</span>
                <ModelIdentity source={source} id={id} name={name} details={details} qualified={qualified} writable={writable} onChanged={onChanged} t={t} /></>
            } },
            { id: 'price', header: t('modelPriceColumn'), render: id => <><span className="gateway-model-cell-label" aria-hidden="true">{t('modelPriceColumn')}</span>
              <ModelPrice source={source} id={id} now={priceNow} t={t} /></> },
            { id: 'release', header: t('modelReleaseColumn'), render: id => {
              const info = modelMetadata(source, id, priceNow)
              return <><span className="gateway-model-cell-label" aria-hidden="true">{t('modelReleaseColumn')}</span>
                {info.releaseDate && info.releaseUrl ? <a className="gateway-model-release" href={info.releaseUrl} target="_blank" rel="noopener noreferrer"
                  title={t('modelReleaseHint')}><time dateTime={info.releaseDate}>{info.releaseDate}</time></a> : <span>—</span>}</>
            } },
          ]} />
      }
      {pages > 1 && <div className="gateway-logs-pagination"><Button type="button" variant="ghost" disabled={currentPage === 0}
        onClick={() => setPage(currentPage - 1)}>{t('gatewayPrevious')}</Button><span>{currentPage + 1} / {pages}</span>
        <Button type="button" variant="ghost" disabled={currentPage + 1 >= pages} onClick={() => setPage(currentPage + 1)}>{t('gatewayNext')}</Button></div>}
    </section>
  }

  function ConfiguredLoras({ source, writable, onChanged, t }) {
    const [query, setQuery] = useState('')
    const [offset, setOffset] = useState(0)
    const [state, setState] = useState({ phase: 'loading', items: [] })
    const [registering, setRegistering] = useState(null), [failed, setFailed] = useState(false)
    async function register(item) {
      if (!writable || !item.latestVersionId || registering) return
      setRegistering(item.id); setFailed(false)
      try {
        await request('gateway/upstreams/' + encodeURIComponent(source.id) + '/lora-versions', {
          method: 'POST', body: { versionId: item.latestVersionId },
        })
        onChanged?.()
      } catch { setFailed(true) } finally { setRegistering(null) }
    }
    useEffect(() => {
      if (!writable || !source.hasCredential) return
      const controller = new AbortController()
      const timer = setTimeout(async () => {
        setState(current => ({ ...current, phase: 'loading' }))
        try {
          const data = await request('gateway/upstreams/' + encodeURIComponent(source.id) + '/discover', {
            method: 'POST', body: { kind: 'loras', keyword: query.trim(), offset }, signal: controller.signal,
          })
          if (!controller.signal.aborted) setState({ phase: 'ready', items: data.items, hasMore: data.hasMore })
        } catch { if (!controller.signal.aborted) setState({ phase: 'error', items: [] }) }
      }, query ? 500 : 0)
      return () => { clearTimeout(timer); controller.abort() }
    }, [source.id, source.hasCredential, writable, query, offset])
    return <section className="gateway-model-catalog" aria-label="LoRA">
      <div className="gateway-model-search-bar"><label className="gateway-search gateway-model-search"><Search size={16} aria-hidden="true" />
        <span className="model-services-sr-only">{t('gatewayDiscoverySearch')}</span><input type="search" value={query}
          placeholder={t('gatewayDiscoverySearch')} onChange={event => { setQuery(event.target.value); setOffset(0) }} /></label></div>
      {state.items.length ? <ResourceTable rows={state.items} rowKey={item => item.id} columns={[
        { id: 'name', header: 'LoRA', render: item => <><span className="gateway-model-cell-label" aria-hidden="true">LoRA</span>
          <strong>{item.title}</strong><div className="gateway-model-description">{item.id}</div></> },
        { id: 'version', header: t('gatewayVersion'), render: item => <><span className="gateway-model-cell-label" aria-hidden="true">{t('gatewayVersion')}</span>{item.latestVersionId ?? '—'}</> },
        { id: 'actions', header: '', render: item => source.pixaiLoraVersions?.some(version => version.id === item.latestVersionId && version.available) ?
          <span>{t('gatewayLoraRegistered')}</span> : item.latestVersionId && writable ?
            <ToolbarButton label={t('gatewayRegisterLora') + ' · ' + item.title} icon={Plus} disabled={Boolean(registering)} onClick={() => register(item)} /> : null },
      ]} /> : <p className="gateway-detail-hint">{t(state.phase === 'loading' ? 'gatewayLoading' : state.phase === 'error' ? 'gatewayDiscoveryFailed' : 'gatewayNoMatches')}</p>}
      {failed && <StatusMessage kind="error">{t('gatewayWriteFailed')}</StatusMessage>}
      {(offset > 0 || state.hasMore) && <div className="gateway-logs-pagination"><Button type="button" variant="ghost" disabled={!offset || state.phase === 'loading'}
        onClick={() => setOffset(value => Math.max(0, value - 20))}>{t('gatewayPrevious')}</Button>
        <Button type="button" variant="ghost" disabled={!state.hasMore || offset >= 10000 || state.phase === 'loading'}
          onClick={() => setOffset(value => value + 20)}>{t('gatewayNext')}</Button></div>}
    </section>
  }

  function DeepseekTools({ source, t }) {
    const current = Date.now() < Date.parse('2027-01-21T00:00:00Z')
    return <section className="gateway-model-catalog gateway-tool-catalog" aria-label={t('deepseekToolsTab')}>
      <ResourceTable rows={deepseekTools} rowKey={item => item.id} columns={[
        { id: 'tool', header: t('deepseekToolsTab'), render: item => <>
          <span className="gateway-model-cell-label" aria-hidden="true">{t('deepseekToolsTab')}</span>
          <strong>{t(item.label)}</strong><div className="gateway-model-description">{t(item.description)}</div>
          <div className="gateway-model-description">{t('deepseekToolId')}: {item.id}</div>
          <div className="gateway-model-description">{t('deepseekCapability')}: {item.capability}</div></> },
        { id: 'price', header: t('modelPriceColumn'), render: item => <>
          <span className="gateway-model-cell-label" aria-hidden="true">{t('modelPriceColumn')}</span>
          <a href={item.documentation} target="_blank" rel="noopener noreferrer" title={t('modelPriceReviewed', { date: '2026-11-22' })}>
            {t(current ? item.price : 'modelPriceUnknown')}</a></> },
        { id: 'endpoint', header: t('deepseekToolEndpoint'), render: item => {
          const url = new URL('/v1/plugins/model-services/v1/deepseek/' + item.path, window.location.origin)
          const unified = new URL('/v1/plugins/model-services/v1/bridge', window.location.origin)
          url.searchParams.set('upstream', source.routingKey ?? source.id)
          return <><span className="gateway-model-cell-label" aria-hidden="true">{t('deepseekToolEndpoint')}</span>
            <span className="gateway-tool-endpoint"><span>{t('deepseekGeneralEndpoint')}</span><code>POST /bridge</code>
              <CopyControl value={unified.href} label={t('gatewayCopyEndpoint') + ' · ' + t('deepseekGeneralEndpoint')} t={t} /></span>
            <span className="gateway-tool-endpoint"><span>{t('deepseekNativeEndpoint')}</span><code>POST /deepseek/{item.path}</code>
              <CopyControl value={url.href} label={t('gatewayCopyEndpoint') + ' · ' + t('deepseekNativeEndpoint')} t={t} /></span></>
        } },
      ]} />
    </section>
  }

  function UpstreamLogs({ source, t, locale }) {
    const [cursors, setCursors] = useState([null])
    const cursor = cursors.at(-1)
    const logs = read('gateway/upstreams/' + encodeURIComponent(source.id) + '/usage?limit=80' +
      (cursor ? '&before=' + encodeURIComponent(cursor) : ''))
    const keys = read('gateway/keys')
    const names = new Map((keys.state.value?.keys ?? []).map(key => [key.id, key.name]))
    const records = logs.state.value?.records ?? []
    const columns = [
      { id: 'time', header: t('gatewayTime'), render: item => date(item.createdAt, locale) },
      { id: 'key', header: t('gatewayKey'), render: item => names.get(item.keyId) ?? '—' },
      { id: 'model', header: t('gatewayModel'), render: item => item.model },
      { id: 'status', header: t('gatewayResult'), render: item => <span className="gateway-badge" data-status={item.status}>{t(
        ({ completed: 'gatewayRequestSuccess', failed: 'gatewayRequestFailed', unknown: 'gatewayRequestUncertain',
          pending: 'gatewayRequestPending', reconciled: 'gatewayRequestReconciled' })[item.status] ?? 'gatewayUnknown')}</span> },
      { id: 'usage', header: t('modelLogsUsage'), render: item => {
        const parts = []
        if (Number.isFinite(item.totalTokens)) parts.push(t('modelUsageTokens', { count: number(item.totalTokens, locale) }))
        if (item.imageUnits > 0) parts.push(t('modelUsageImages', { count: number(item.imageUnits, locale) }))
        if (item.videoSeconds > 0) parts.push(t('modelUsageVideo', { count: number(item.videoSeconds, locale) }))
        if (item.audioRequests > 0) parts.push(t('modelUsageAudio', { count: number(item.audioRequests, locale) }))
        if (item.toolRequests > 0) parts.push(t('modelUsageTools', { count: number(item.toolRequests, locale) }))
        return parts.length ? parts.join(' · ') : '—'
      } },
    ]
    return <div className="gateway-upstream-logs">
      <Feedback state={logs.state} t={t} />
      {logs.state.value && <>
        {records.length ? <div className="gateway-table gateway-upstream-log-table" tabIndex={0} aria-label={t('modelLogsTab')}>
          <ResourceTable rows={records} columns={columns} rowKey={item => item.id} /></div> :
          <Empty icon={Activity} title={t('modelLogsEmpty')} detail="" />}</>}
      {logs.state.value && (cursors.length > 1 || logs.state.value.hasMore) && <div className="gateway-logs-pagination">
        <Button type="button" variant="ghost" disabled={cursors.length <= 1 || logs.state.phase !== 'ready'}
          onClick={() => setCursors(value => value.slice(0, -1))}>{t('gatewayPrevious')}</Button>
        <Button type="button" variant="ghost" disabled={!logs.state.value.hasMore || !logs.state.value.nextCursor || logs.state.phase !== 'ready'}
          onClick={() => setCursors(value => [...value, logs.state.value.nextCursor])}>{t('gatewayNext')}</Button>
      </div>}
    </div>
  }

  function QuotaMeters({ windows, t, locale }) {
    const [now, setNow] = useState(() => Date.now())
    const entries = Object.entries(windows)
    const active = entries.some(([, item]) => quotaReset(item?.resetsAt, now, locale).state === 'future')
    useEffect(() => {
      if (!active) return
      const update = () => setNow(Date.now())
      update()
      const timer = setInterval(update, 1000)
      document.addEventListener('visibilitychange', update)
      window.addEventListener('focus', update)
      return () => {
        clearInterval(timer)
        document.removeEventListener('visibilitychange', update)
        window.removeEventListener('focus', update)
      }
    }, [active])
    const labels = { rolling: 'gatewayAllowanceRolling', weekly: 'gatewayAllowanceWeekly', monthly: 'gatewayAllowanceMonthly' }
    return <span className="gateway-quota-meters">{entries.map(([name, item]) => {
      const label = labels[name] ? t(labels[name]) : name
      const used = Number.isFinite(item?.usedPercent) ? item.usedPercent : null
      const reset = quotaReset(item?.resetsAt, now, locale)
      const countdown = reset.state === 'future' ? t('gatewayResetIn', { time: reset.duration }) :
        t(reset.state === 'passed' ? 'gatewayResetReached' : 'gatewayResetUnknown')
      const exact = reset.state === 'unknown' ? null : quotaResetTime(reset.instant, locale)
      return <span className="gateway-quota-meter" key={name}>
        <span>{label}</span>
        <progress max="100" value={used ?? undefined} aria-label={label + ' · ' + (used === null ? t('gatewayUnknown') : t('gatewayUsedPercent', { value: used }))} />
        <span>{used === null ? '—' : used + '%'}</span>
        {exact ? <Popover><PopoverTrigger asChild><button type="button" className="gateway-quota-reset"
          aria-label={label + ' · ' + countdown + ' · ' + t('gatewayResetTime')} title={t('gatewayResetTime') + ' · ' + exact}>
          <time dateTime={new Date(reset.instant).toISOString()}>{countdown}</time></button></PopoverTrigger>
          <PopoverContent align="end" className="gateway-quota-reset-popover" onOpenAutoFocus={event => event.preventDefault()}>
            <time dateTime={new Date(reset.instant).toISOString()}>{exact}</time>
          </PopoverContent></Popover> : <span className="gateway-quota-reset">{countdown}</span>}
      </span>
    })}</span>
  }

  function UpstreamBalance({ item, writable, t, locale }) {
    const [result, setResult] = useState({ phase: 'idle' })
    const pending = useRef(null)
    const supported = providerBalanceKind(item), links = providerLinks(item)
    const billingPage = links?.billing ?? null
    const label = supported === 'opencode-go' ? 'gatewayPlanAllowance' : supported === 'fish-mcp' ? 'gatewayWebCredits' :
      supported === 'openrouter' ? 'gatewayAccountBalance' : supported ? 'gatewayApiBalance' : 'gatewayUpstreamBalance'
    const BalanceIcon = icons.Gauge ?? Activity, RefreshIcon = icons.RefreshCw ?? RotateCcw
    const path = 'gateway/upstreams/' + encodeURIComponent(item.id) + '/balance'
    useEffect(() => {
      const cacheRequest = new AbortController()
      if (writable && supported && item.hasCredential) {
        request(path, { signal: cacheRequest.signal }).then(value => {
          if (value?.status === 'available' && !cacheRequest.signal.aborted) setResult(current => {
            if (current.value?.observedAt && current.value.observedAt >= value.observedAt) return current
            return { ...current, value, phase: current.phase === 'loading' ? 'loading' : 'ready' }
          })
        }).catch(() => {})
        loadBalance()
      } else setResult({ phase: 'idle' })
      return () => { cacheRequest.abort(); pending.current?.abort(); pending.current = null }
    }, [writable, item.id, item.hasCredential, item.hasBalanceCredential, supported])
    async function loadBalance() {
      if (!writable || pending.current) return
      const controller = new AbortController()
      pending.current = controller
      setResult(current => ({ ...current, phase: 'loading', code: null }))
      try {
        const value = await request(path, { method: 'POST', body: {}, signal: controller.signal })
        if (!controller.signal.aborted) setResult(current => value?.status === 'available' ? { phase: 'ready', value } : { ...current, phase: 'error' })
      } catch (error) { if (!controller.signal.aborted) setResult(current => ({ ...current, phase: 'error', code: error?.code })) }
      finally { if (pending.current === controller) pending.current = null }
    }
    const value = result.value
    const money = amount => Number(amount).toLocaleString(locale, { maximumFractionDigits: 6 })
    const row = (name, content, icon = BalanceIcon, controls = false) => {
      const Icon = icon
      const href = ['gatewayUpstreamBalance', 'gatewayAccountBalance', 'gatewayApiBalance', 'gatewayPlanAllowance', 'gatewayPackageCredits', 'gatewayExtraCredits'].includes(name) ? billingPage : null
      const tooltip = [t(result.phase === 'error' ? 'gatewayBalanceUnavailable' : 'gatewayBalanceRefresh'),
        value?.observedAt && t('gatewayUpdatedAt', { time: date(value.observedAt, locale) })].filter(Boolean).join(' · ')
      return <div key={name}><dt><ProviderAttribute icon={Icon} label={t(name)} href={href} /></dt>
        <dd className="gateway-upstream-balance">{content}{controls && writable && <span className="gateway-balance-controls">
          <ToolbarButton label={tooltip} icon={RefreshIcon} disabled={result.phase === 'loading'} onClick={loadBalance} /></span>}</dd></div>
    }
    if (!supported) return row(label, t('gatewayBalanceUnsupported'))
    if (!item.hasCredential) return row(label, t(supported === 'fish-mcp' ? 'fishMcpExpired' : 'gatewayMissingCredential'))
    if (!value) return row(label, t(result.phase === 'error' ? result.code === 'provider_unauthorized' ? 'gatewayBalanceUnauthorized' :
      'gatewayBalanceUnavailable' : 'gatewayBalanceLoading'), BalanceIcon, true)
    if (value.windows && typeof value.windows === 'object' && !Array.isArray(value.windows) && Object.keys(value.windows).length) {
      return row('gatewayPlanAllowance', <QuotaMeters windows={value.windows} t={t} locale={locale} />, BalanceIcon, true)
    }
    if (value.kind === 'fish-audio') return row(label, value.credit, BalanceIcon, true)
    if (value.kind === 'deepseek') return row(label, value.balances.map(balance =>
      <span key={balance.currency}>{t('gatewayBalanceAmount', { currency: balance.currency, value: balance.total })}</span>), BalanceIcon, true)
    if (value.kind === 'fish-mcp') return <>
      {row('gatewayPackageCredits', number(value.packageBalance, locale), BalanceIcon, true)}
      {row('gatewayExtraCredits', number(value.extraBalance, locale))}
      {value.cycleEndsAt && row('gatewayResetTime', <time dateTime={value.cycleEndsAt}>{date(value.cycleEndsAt, locale)}</time>, Clock)}
    </>
    if (value.kind === 'openrouter') return <>
      {row('gatewayAccountBalance', value.walletStatus === 'available' ? money(value.wallet.totalCredits - value.wallet.totalUsage) + ' USD' :
        t(value.walletStatus === 'management_key_required' ? 'gatewayBalanceManagementRequired' : value.walletStatus === 'management_key_invalid' ?
          'gatewayBalanceManagementInvalid' : 'gatewayBalanceUnavailable'), BalanceIcon, true)}
      {row('gatewayKeyAllowance', value.keyRemaining === null ? t(value.keyLimit === null ? 'gatewayUnbounded' : 'gatewayBalanceUnavailable') : money(value.keyRemaining) + ' USD')}
      {row('gatewayKeyUsage', money(value.keyUsage) + ' USD', Activity)}
    </>
    return null
  }

  function Upstreams() {
    const { t, locale } = useTranslation()
    const navigation = useWorkspaceNavigation()
    const overview = read('gateway/overview')
    const [query, setQuery] = useState('')
    const [selectedId, setSelectedId] = useState(() => new URL(window.location.href).searchParams.get('model-upstream'))
    const [editor, setEditor] = useState(() => new URL(window.location.href).searchParams.get('model-upstream-editor'))
    const sourceId = typeof selectedId === 'string' && /^[a-z0-9][a-z0-9._~-]{0,127}$/i.test(selectedId) ? selectedId : null
    const summarySupported = overview.state.value?.upstreamSummaryVersion === 1
    let resourcePath = 'gateway/upstreams'
    if (summarySupported && sourceId) resourcePath = `gateway/upstreams/${sourceId}/detail`
    else if (summarySupported && !query.trim() && (editor !== 'edit' || selectedId?.startsWith('inventory:'))) {
      resourcePath = 'gateway/upstreams-summary'
    }
    const resource = read(resourcePath,
      Boolean(overview.state.value?.available && overview.state.value?.canManage))
    const inventory = read('services')
    const localSettings = read('local-settings', Boolean(inventory.state.value?.canConfigure))
    const [editorOrigin, setEditorOrigin] = useState(() => new URL(window.location.href).searchParams.get('model-upstream-editor-from'))
    const [editorDirty, setEditorDirty] = useState(false)
    const [editorPending, setEditorPending] = useState(false)
    const [optimistic, setOptimistic] = useState(null)
    const [editorSnapshot, setEditorSnapshot] = useState(null)
    const editorWasAuthorized = useRef(false)
    const [sourceRevision, setSourceRevision] = useState(0)
    const [connecting, setConnecting] = useState(null)
    const [fishConnecting, setFishConnecting] = useState(null)
    const [detailTab, setDetailTab] = useState(() => readUpstreamView(window.location.search).tab)
    const [modelCategory, setModelCategory] = useState(() => readUpstreamView(window.location.search).category)
    const [extensionTab, setExtensionTab] = useState(() => readUpstreamView(window.location.search).extension)
    const [detailMenuOpen, setDetailMenuOpen] = useState(false)
    const [preparing, setPreparing] = useState(false)
    const [prepareFailed, setPrepareFailed] = useState(false)
    const data = resource.state.value
    const duplicateModels = useMemo(() => {
      if (Array.isArray(data?.duplicateModels)) return new Set(data.duplicateModels)
      const owners = new Map()
      for (const upstream of data?.upstreams ?? []) if (upstream.enabled) for (const id of new Set(upstream.models ?? [])) {
        owners.set(id, (owners.get(id) ?? 0) + 1)
      }
      return new Set([...owners].filter(([, count]) => count > 1).map(([id]) => id))
    }, [data?.upstreams])
    const groupCounts = useMemo(() => new Map((data?.upstreams ?? []).map(item => [item.id,
      Array.isArray(item.modelGroupCounts) ? item.modelGroupCounts : modelGroups(item).map(group => ({ category: group.category, count: group.ids.length }))])),
    [data?.upstreams])
    const localSources = (inventory.state.value?.services ?? []).map(service => {
      let port = null
      try { if (service.id === 'local' && service.clientEndpoint) port = Number(new URL(service.clientEndpoint).port) || null } catch { /* unavailable details remain empty */ }
      return { id: 'inventory:' + service.id, name: service.label ?? t('local'), provider: service.provider,
        localInventory: true, localServiceId: service.id, localProvider: service.provider, localPort: port,
        clientEndpoint: service.clientEndpoint, enabled: true, models: [] }
    })
    const localSource = localSources.find(item => item.localServiceId === 'local')
    const localCanConfigure = Boolean(inventory.state.value?.canConfigure)
    const allowLocal = Boolean(localSources.length || inventory.state.phase === 'loading')
    const items = filtered([...localSources, ...visibleGatewayUpstreams(data?.upstreams)], query,
      item => [item.name, upstreamName(item, t), item.baseUrl, ...(item.models ?? [])])
    const selected = localSources.find(item => item.id === selectedId) ?? data?.upstreams?.find(item => item.id === selectedId) ??
      (optimistic?.id === selectedId ? optimistic : null)
    const selectedGroups = useMemo(() => modelGroups(selected ?? {}), [selected])
    const hasProxyManagement = selected?.provider === 'cli-proxy' && selected.hasManagementCredential
    const hasDeepseekTools = providerBrand(selected) === 'deepseek'
    const visibleDetailTab = ['models', 'logs'].includes(detailTab) || detailTab === 'tools' && hasDeepseekTools ||
      hasProxyManagement && ['accounts', 'config', 'extensions', 'runtime', 'all'].includes(detailTab) ? detailTab : 'models'
    const visibleModelCategory = modelCategory === 'all' || modelCategory === 'lora' && selected?.provider === 'pixai' ||
      selectedGroups.some(group => group.category === modelCategory) ? modelCategory : 'all'
    const writable = overview.state.phase === 'ready' && resource.state.phase === 'ready' && overview.state.value?.available && data?.canManage
    if (data?.canManage || localCanConfigure) editorWasAuthorized.current = true
    const saveRef = useRef(null)
    const guard = useFormGuard(Boolean(editor), editorDirty, editorPending, saveRef, navigation, t)
    useFocusAfterEditor(Boolean(editor), Boolean(selectedId), '.gateway-add-upstream',
      editorOrigin === 'list' ? editorSnapshot?.id : null)
    const breadcrumbIcon = useCallback(props => selected ? <BreadcrumbProviderIcon {...props} source={selected} /> : null,
      [selected?.id, selected?.provider, selected?.baseUrl, selected?.enabled])
    const sourceCrumb = { label: upstreamName(selected, t) ?? t('gatewayUpstreamDetail'), ...(selected && {
      icon: breadcrumbIcon, ariaLabel: t('modelStatusLabel', { name: upstreamName(selected, t),
        status: t(selected.enabled ? 'gatewayEnabledState' : 'gatewayDisabledState') }) }) }
    const hasHostBreadcrumbs = useWorkspaceBreadcrumbs(
      editor === 'new' ? [{ label: t('gatewayAddUpstream') }] :
        editor === 'edit' ? [{ ...sourceCrumb, href: detailUrl(selectedId), onActivate: event => { event?.preventDefault(); leaveEditorTo(selectedId) } },
          { label: t('gatewayEditUpstream') }] : selectedId ? [sourceCrumb] : [],
      { back: editor ? { label: t(editor === 'new' || editorOrigin === 'list' ? 'gatewayBackUpstreams' : 'gatewayBackDetail'),
        href: editorBackUrl(), onActivate: leaveEditor } :
        selectedId ? { label: t('gatewayBackUpstreams'), href: detailUrl(null), onActivate: event => navigateDetail(event, null) } : undefined,
        root: editor ? { href: detailUrl(null), onActivate: event => { event?.preventDefault(); leaveEditorTo(null) } } : undefined },
    )
    useEffect(() => {
      const sync = () => {
        const url = new URL(window.location.href)
        setSelectedId(url.searchParams.get('model-upstream'))
        setEditor(url.searchParams.get('model-upstream-editor'))
        setEditorOrigin(url.searchParams.get('model-upstream-editor-from'))
        syncView(url.search)
      }
      window.addEventListener('popstate', sync)
      return () => window.removeEventListener('popstate', sync)
    }, [])
    useEffect(() => {
      if (!navigation) return
      const params = new URLSearchParams(navigation.search)
      setSelectedId(params.get('model-upstream')); setEditor(params.get('model-upstream-editor')); setEditorOrigin(params.get('model-upstream-editor-from'))
      syncView(navigation.search)
    }, [navigation?.search])
    useEffect(() => { setDetailMenuOpen(false) }, [selectedId])
    useEffect(() => { if (editor === 'edit' && selected && editorSnapshot?.id !== selected.id) setEditorSnapshot(selected) },
      [editor, selected?.id, editorSnapshot?.id])
    function syncView(search) {
      const view = readUpstreamView(search)
      setDetailTab(view.tab); setModelCategory(view.category); setExtensionTab(view.extension)
    }
    function navigateView(href) {
      syncView(new URL(href, window.location.href).search)
      pushLocation(navigation, href)
    }
    function clearView(url) { for (const key of upstreamViewParams) url.searchParams.delete(key) }
    function updateView(key, value, defaultValue) {
      const url = new URL(window.location.href)
      if (!value || value === defaultValue) url.searchParams.delete(key)
      else url.searchParams.set(key, value)
      pushLocation(navigation, url.pathname + url.search + url.hash)
    }
    function detailUrl(id) {
      const url = new URL(window.location.href)
      if (!id || url.searchParams.get('model-upstream') !== id) clearView(url)
      if (id) url.searchParams.set('model-upstream', id)
      else url.searchParams.delete('model-upstream')
      url.searchParams.delete('model-upstream-editor')
      url.searchParams.delete('model-upstream-editor-from')
      return url.pathname + url.search + url.hash
    }
    function editorBackUrl() { return detailUrl(editor === 'new' || editorOrigin === 'list' ? null : selectedId) }
    function openEditor(item) {
      const url = new URL(window.location.href)
      if (!item?.id || url.searchParams.get('model-upstream') !== item.id) clearView(url)
      if (item?.id) url.searchParams.set('model-upstream', item.id)
      else url.searchParams.delete('model-upstream')
      url.searchParams.set('model-upstream-editor', item?.id ? 'edit' : 'new')
      const from = item?.id && selectedId === item.id ? 'detail' : 'list'
      url.searchParams.set('model-upstream-editor-from', from)
      navigateView(url.pathname + url.search + url.hash)
      setSelectedId(item?.id ?? null); setEditor(item?.id ? 'edit' : 'new'); setEditorOrigin(from)
      setEditorSnapshot(item && Array.isArray(item.models) ? item : null); setEditorDirty(false)
    }
    function leaveEditorTo(id) {
      guard.ask(() => {
        navigateView(detailUrl(id))
        setEditor(null); setSelectedId(id); setEditorDirty(false)
      })
    }
    function leaveEditor() { leaveEditorTo(editor === 'new' || editorOrigin === 'list' ? null : selectedId) }
    function navigateDetail(event, id) {
      if (event && (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) return
      event?.preventDefault()
      navigateView(detailUrl(id))
      setSelectedId(id)
    }
    function changed() { resource.refresh(); overview.refresh(); inventory.refresh(); localSettings.refresh(); setSourceRevision(value => value + 1) }
    function saved(source, result = {}) {
      const id = result.local && !result.enabled || editor === 'edit' && editorOrigin === 'list' ? null : source?.id ?? selectedId
      if (source) setOptimistic(source); else if (result.local) setOptimistic(null)
      navigateView(detailUrl(id))
      setSelectedId(id); setEditor(null); setEditorDirty(false); changed()
    }
    async function remove(item) { await request('gateway/upstreams/' + encodeURIComponent(item.id), { method: 'DELETE' }); resource.refresh(); overview.refresh()
      if (selectedId === item.id) { navigateView(detailUrl(null)); setSelectedId(null) } }
    async function enableManaged() {
      if (preparing) return
      setPreparing(true); setPrepareFailed(false)
      try { await request('gateway/managed-proxy', { method: 'POST', body: {} }); resource.refresh(); overview.refresh() }
      catch (error) { setPrepareFailed(error?.code === 'managed_proxy_recovery_required' ? 'gatewayManagedRecoveryRequired' : 'gatewayManagedFailed') } finally { setPreparing(false) }
    }
    async function stopManaged() { await request('gateway/managed-proxy', { method: 'DELETE' }); resource.refresh(); overview.refresh() }
    async function disconnectFish(item) {
      await request('gateway/fish-mcp/' + encodeURIComponent(item.id) + '/disconnect', { method: 'POST', body: {} })
      resource.refresh(); overview.refresh()
    }
    function actions(item) {
      if (item.localInventory) return { onEdit: localCanConfigure && item.localServiceId === 'local' ? openEditor : undefined }
      const links = providerLinks(item), unique = new Set()
      const external = [['home', 'providerHome', Globe], ['docs', 'providerDocs', icons.BookOpen ?? Layers],
        ['console', 'providerConsole', Settings], ['keys', 'providerKeys', KeyRound], ['billing', 'providerBilling', icons.Gauge ?? Activity]]
        .filter(([kind]) => links?.[kind] && !unique.has(links[kind]) && unique.add(links[kind]))
        .map(([kind, label, icon]) => ({ label: t(label), icon, href: links[kind] }))
      if (item.provider === 'fish-mcp') return {
        onDelete: writable && item.hasLocalAuthorization ? disconnectFish : undefined,
        deleteLabel: t('fishMcpDisconnect'), deleteDetail: t('fishMcpDisconnectDetail'),
        actions: [...(writable ? [{ label: t('fishMcpReconnect'), icon: KeyRound, primary: true, run: () => setFishConnecting(item) }] : []), ...external],
      }
      return { onEdit: writable ? openEditor : undefined, onDelete: writable && !item.managed ? remove : undefined,
        onConnect: writable && item.enabled && item.provider === 'cli-proxy' && item.hasManagementCredential ? setConnecting : undefined,
        onStop: writable && item.managed && item.enabled ? stopManaged : undefined,
        onEnable: writable && item.managed && !item.enabled ? enableManaged : undefined, actions: external }
    }
    if (editor === 'new' || editor === 'edit') return <div className="gateway-page gateway-resource-page">
      {!hasHostBreadcrumbs && <PageToolbar className="gateway-toolbar"><Button asChild type="button" size="icon" variant="ghost">
        <a href={editorBackUrl()} onClick={event => { event.preventDefault(); leaveEditor() }}
          aria-label={t(editor === 'new' || editorOrigin === 'list' ? 'gatewayBackUpstreams' : 'gatewayBackDetail')}>
          <ArrowLeft size={19} aria-hidden="true" /></a></Button></PageToolbar>}
      <SectionStatus overview={overview} resource={resource} t={t} allowLocal={allowLocal} />
      {(editor === 'new' && editorWasAuthorized.current || editor === 'edit' && (selected || editorSnapshot?.id === selectedId)) &&
        <UpstreamEditor key={editor === 'new' ? 'new' : selectedId}
          item={editor === 'edit' ? selected ?? editorSnapshot : null} onClose={leaveEditor} onSaved={saved} saveRef={saveRef}
          managedAvailable={Boolean(overview.state.value?.managedAvailable)} managedSource={data?.upstreams?.find(item => item.managed)}
          localSettings={localSettings.state.value?.settings} localSettingsPhase={localSettings.state.phase}
          localCanConfigure={localCanConfigure} localSource={localSource}
          onDirtyChange={setEditorDirty} onPendingChange={setEditorPending} canSubmit={Boolean(writable)} t={t} />}
      {guard.dialog}
    </div>
    if (selectedId?.startsWith('inventory:')) return <div className="gateway-page gateway-resource-page">
      {!hasHostBreadcrumbs && <PageToolbar className="gateway-toolbar"><Button asChild type="button" size="icon" variant="ghost">
        <a href={detailUrl(null)} onClick={event => navigateDetail(event, null)} aria-label={t('gatewayBackUpstreams')}><ArrowLeft size={19} aria-hidden="true" /></a></Button></PageToolbar>}
      {selected?.localInventory && localCanConfigure && selected.localServiceId === 'local' && <PageToolbar align="end" className="gateway-toolbar gateway-header-actions">
        <GatewayActions item={selected} type="upstream" t={t} {...actions(selected)} open={detailMenuOpen}
          setOpen={setDetailMenuOpen} className="gateway-detail-actions" /></PageToolbar>}
      <Feedback state={inventory.state} t={t} />
      {selected?.localInventory && LocalModelPage ? (selected.localServiceId === 'local' && localSettings.state.value?.settings?.gatewaySourceId ?
        <Tabs value={detailTab === 'logs' ? 'logs' : 'models'} onValueChange={value => { setDetailTab(value); updateView('model-upstream-tab', value, 'models') }} className="gateway-upstream-detail-tabs">
          <TabsList variant="line"><TabsTrigger value="models" icon={Layers}>{t('modelTab')}</TabsTrigger>
            <TabsTrigger value="logs" icon={Activity}>{t('modelLogsTab')}</TabsTrigger></TabsList>
          <TabsContent value="models" className="gateway-upstream-detail-tab"><LocalModelPage key={selected.id} serviceId={selected.localServiceId} embedded /></TabsContent>
          <TabsContent value="logs" className="gateway-upstream-detail-tab"><UpstreamLogs key={localSettings.state.value.settings.gatewaySourceId}
            source={{ id: localSettings.state.value.settings.gatewaySourceId }} t={t} locale={locale} /></TabsContent>
        </Tabs> : <LocalModelPage key={selected.id} serviceId={selected.localServiceId} embedded />) :
        inventory.state.phase === 'ready' && <Empty icon={Server} title={t('gatewayNoMatches')} detail=""><Button asChild variant="ghost">
          <a href={detailUrl(null)} onClick={event => navigateDetail(event, null)}>{t('gatewayBackUpstreams')}</a></Button></Empty>}
    </div>
    if (selectedId) return <div className="gateway-page gateway-resource-page gateway-upstream-detail-page">
      {!hasHostBreadcrumbs && <PageToolbar className="gateway-toolbar"><Button asChild type="button" size="icon" variant="ghost">
        <a href={detailUrl(null)} onClick={event => navigateDetail(event, null)} aria-label={t('gatewayBackUpstreams')} title={t('gatewayBackUpstreams')}>
          <ArrowLeft size={19} aria-hidden="true" /></a></Button></PageToolbar>}
      {selected && writable && <PageToolbar align="end" className="gateway-toolbar gateway-header-actions">
        <GatewayActions item={selected} type="upstream" t={t} {...actions(selected)} open={detailMenuOpen}
          setOpen={setDetailMenuOpen} className="gateway-detail-actions" />
      </PageToolbar>}
      <SectionStatus overview={overview} resource={resource} t={t} allowLocal={allowLocal} />
      {preparing && <StatusMessage kind="info">{t('gatewayManagedPreparing')}</StatusMessage>}
      {prepareFailed && <StatusMessage kind="error">{t(prepareFailed)}</StatusMessage>}
      {data && (selected ? <>
        <dl className="gateway-detail-properties gateway-upstream-properties" aria-label={t('gatewayServiceInfo')}>
          <div><dt><span className="gateway-upstream-property-icon"><Info size={20} aria-hidden="true" /></span><span>{t('modelDescriptionColumn')}</span></dt><dd><ProviderIntroduction source={selected} t={t} /></dd></div>
          {providerBalanceKind(selected) === 'opencode-go' && <div><dt><span className="gateway-upstream-property-icon"><Activity size={20} aria-hidden="true" /></span><span>{t('modelPriceColumn')}</span></dt>
            <dd><a href="https://opencode.ai/docs/console/go/" target="_blank" rel="noopener noreferrer" title={t('modelPriceReviewed', { date: '2026-11-22' })}>
              {t(Date.now() < Date.parse('2027-01-21T00:00:00Z') ? 'gatewayGoPlanPricing' : 'modelPriceUnknown')}</a></dd></div>}
          <div><dt><ProviderAttribute icon={Globe} label={t('gatewayBaseUrl')} href={providerLinks(selected)?.docs} /></dt><dd>{selected.baseUrl}</dd></div>
          {selected.provider === 'fish-mcp' ? <div><dt><ProviderAttribute icon={KeyRound} label={t('modelAuthorization')} href={providerLinks(selected)?.console} /></dt>
            <dd>{t(selected.hasCredential ? 'fishMcpConnected' : 'fishMcpExpired')}</dd></div> :
            <div><dt><ProviderAttribute icon={KeyRound} label={t('gatewayCredential')} href={providerLinks(selected)?.keys ?? providerLinks(selected)?.console} /></dt>
              <dd>{t(selected.hasCredential ? 'gatewayCredentialSet' : providerBrand(selected) ? 'gatewayMissingCredential' : 'gatewayCredentialNone')}</dd></div>}
          <UpstreamBalance key={[selected.id, selected.provider, selected.baseUrl, selected.hasCredential, sourceRevision].join(':')}
            item={selected} writable={Boolean(writable)} t={t} locale={locale} />
        </dl>
        <Tabs value={visibleDetailTab} onValueChange={value => { setDetailTab(value); updateView('model-upstream-tab', value, 'models') }} className="gateway-upstream-detail-tabs">
        <TabsList variant="line"><TabsTrigger value="models" icon={Layers}>{t('modelTab')}</TabsTrigger>
          {hasDeepseekTools && <TabsTrigger value="tools" icon={Settings}>{t('deepseekToolsTab')}</TabsTrigger>}
          <TabsTrigger value="logs" icon={Activity}>{t('modelLogsTab')}</TabsTrigger>
          {hasProxyManagement && <>
            <TabsTrigger value="accounts" icon={KeyRound}>{t('proxyAccounts')}</TabsTrigger>
            <TabsTrigger value="config" icon={Settings}>{t('proxyConfig')}</TabsTrigger>
            <TabsTrigger value="extensions" icon={icons.Puzzle}>{t('proxyExtensions')}</TabsTrigger>
            <TabsTrigger value="runtime" icon={Activity}>{t('proxyRuntime')}</TabsTrigger>
            <TabsTrigger value="all" icon={icons.Terminal}>{t('proxyAll')}</TabsTrigger>
          </>}</TabsList>
        <TabsContent value="models" className="gateway-upstream-detail-tab">
          <div className="gateway-model-browser"><div className="gateway-model-filters" role="toolbar" aria-label={t('modelFilterLabel')}>
            {[{ category: 'all', Icon: LayoutGrid, label: t('modelFilterAll') }, ...selectedGroups.map(group => ({
              category: group.category, Icon: categoryIcons[group.category] ?? Layers, label: t(categoryLabels[group.category]),
            })), ...(selected.provider === 'pixai' ? [{ category: 'lora', Icon: icons.Lora ?? Layers, label: 'LoRA' }] : [])].map(({ category, Icon, label }) => <ToolbarButton key={category} label={label} icon={Icon}
              className="gateway-model-filter" data-selected={visibleModelCategory === category}
              aria-pressed={visibleModelCategory === category} onClick={() => { setModelCategory(category); updateView('model-upstream-category', category, 'all') }} />)}
          </div><div className="gateway-detail-scroll" tabIndex={0}>
            {visibleModelCategory === 'lora' ? <ConfiguredLoras key={selected.id} source={selected} writable={writable} onChanged={resource.refresh} t={t} /> :
              <ConfiguredModels source={selected} category={visibleModelCategory} duplicateModels={duplicateModels} writable={writable} onChanged={resource.refresh} t={t} locale={locale} />}
          </div></div>
        </TabsContent>
        {hasDeepseekTools && <TabsContent value="tools" className="gateway-upstream-detail-tab"><div className="gateway-detail-scroll" tabIndex={0}>
          <DeepseekTools source={selected} t={t} /></div></TabsContent>}
        <TabsContent value="logs" className="gateway-upstream-detail-tab">
          <UpstreamLogs key={selected.id} source={selected} t={t} locale={locale} />
        </TabsContent>
        {hasProxyManagement && ['accounts', 'config', 'extensions', 'runtime', 'all'].map(view =>
          <TabsContent value={view} className="gateway-upstream-detail-tab" key={view}>
            <ProxyManagement source={selected} embedded view={view} extensionTab={extensionTab}
              onExtensionTabChange={value => { setExtensionTab(value); updateView('model-upstream-extension-tab', value, 'installed') }} />
          </TabsContent>)}
      </Tabs></> : <Empty icon={Server} title={t('gatewayNoMatches')} detail=""><Button asChild variant="ghost"><a href={detailUrl(null)} onClick={event => navigateDetail(event, null)}>{t('gatewayBackUpstreams')}</a></Button></Empty>)}
      {connecting && <SubscriptionDialog source={connecting} onClose={() => setConnecting(null)} t={t} />}
      {fishConnecting && <FishMcpDialog source={fishConnecting.id ? fishConnecting : null} automaticAvailable={overview.state.value?.fishMcpAutomaticAvailable} onClose={() => setFishConnecting(null)} onConnected={changed} t={t} />}
    </div>
    return <div className="gateway-page gateway-resource-page">
      <PageToolbar className="gateway-toolbar"><SearchBox label={t('gatewaySearchUpstreams')} value={query} onChange={setQuery} />
        {writable && !data?.upstreams?.some(item => item.provider === 'fish-mcp') &&
          <Button type="button" size="icon" variant="outline" onClick={() => setFishConnecting({})}
            aria-label={t('fishMcpConnect')} title={t('fishMcpConnect')}><KeyRound size={19} aria-hidden="true" /></Button>}
        {(writable || localCanConfigure) && <Button type="button" size="icon" className="gateway-add-upstream" onClick={() => openEditor(null)} aria-label={t('gatewayAddUpstream')} title={t('gatewayAddUpstream')}>
          <Plus size={19} aria-hidden="true" /></Button>}</PageToolbar>
      <SectionStatus overview={overview} resource={resource} t={t} allowLocal={allowLocal} />
      <Feedback state={inventory.state} t={t} />
      {preparing && <StatusMessage kind="info">{t('gatewayManagedPreparing')}</StatusMessage>}
      {prepareFailed && <StatusMessage kind="error">{t(prepareFailed)}</StatusMessage>}
      {(data || inventory.state.value) && <>
        {!items.length ? <Empty icon={Server} title={t(query ? 'gatewayNoMatches' : 'gatewayNoUpstreams')}
          detail={query ? '' : t('gatewayNoUpstreamsDetail')}>{(writable || localCanConfigure) && !query &&
            <Button type="button" onClick={() => openEditor(null)}><Plus size={17} aria-hidden="true" />{t('gatewayAddUpstream')}</Button>}</Empty> :
          <ul className="gateway-cards gateway-upstream-cards" tabIndex={0}>{items.map(item => {
            const groups = (groupCounts.get(item.id) ?? []).map(group => ({ category: group.category, count: number(group.count, locale) }))
            if (item.provider === 'pixai' && providerBrand(item) === 'pixai') {
              const count = item.pixaiLoraCount, displayed = count ? (count.exact ? '' : '≥') + number(count.value, locale) : '—'
              const image = groups.findIndex(group => group.category === 'image')
              groups.splice(image < 0 ? 0 : image + 1, 0, { category: 'lora', count: displayed })
            }
            const summary = item.localInventory ? t(item.localProvider === 'ollama' ? 'providerOllama' : 'providerCompatible') : groups.length ? groups.map(group => t('modelCategoryCount', {
              type: t(categoryLabels[group.category]), count: group.count })).join(' · ') : t('gatewayNoModels')
            return <GatewayRow card item={item} key={item.id} type="upstream" t={t} {...actions(item)}>
            <a className="gateway-upstream-link" href={detailUrl(item.id)} onClick={event => navigateDetail(event, item.id)}
              aria-label={t('gatewayViewUpstream', { name: upstreamName(item, t) }) + ' · ' + t(item.enabled ? 'gatewayEnabledState' : 'gatewayDisabledState') +
                (item.enabled && providerBrand(item) && !item.hasCredential ? ' · ' + t(item.provider === 'fish-mcp' ? 'fishMcpExpired' : 'gatewayMissingCredential') : '') + ' · ' + summary}
              onKeyDown={event => {
                if (!['ArrowLeft', 'ArrowRight'].includes(event.key) || event.altKey || event.ctrlKey || event.metaKey) return
                const counts = event.currentTarget.querySelector('.gateway-upstream-counts')
                if (counts && counts.scrollWidth > counts.clientWidth) {
                  event.preventDefault(); counts.scrollBy({ left: event.key === 'ArrowRight' ? 100 : -100, behavior: 'auto' })
                }
              }}>
              <div className="gateway-upstream-header"><BreadcrumbProviderIcon source={item} aria-hidden="true" /><div className="gateway-upstream-title"><strong title={upstreamName(item, t)}>{upstreamName(item, t)}</strong></div></div>
              <div className="gateway-upstream-content"><p className="gateway-upstream-description">{t(item.localInventory ? item.localServiceId === 'local' ? 'gatewayLocalDescription' : 'gatewayInventoryDescription' : providerDescriptionKey(item))}</p>
                <div className="gateway-upstream-model-count">
                  <span className="gateway-upstream-counts" title={summary}>{item.localInventory ? <span title={summary}><LocalIcon size={15} aria-hidden="true" />—</span> : groups.length ? groups.map(group => {
                    const Icon = categoryIcons[group.category] ?? Layers
                    const label = t('modelCategoryCount', { type: t(categoryLabels[group.category]), count: group.count })
                    return <span key={group.category} title={label} aria-label={label}><Icon size={15} aria-hidden="true" />{group.count}</span>
                  }) : <span title={t('gatewayNoModels')}><LayoutGrid size={15} aria-hidden="true" />0</span>}</span>
                  <ArrowRight size={15} aria-hidden="true" /></div></div>
            </a>
          </GatewayRow>})}</ul>}
      </>}
      {connecting && <SubscriptionDialog source={connecting} onClose={() => setConnecting(null)} t={t} />}
      {fishConnecting && <FishMcpDialog source={fishConnecting.id ? fishConnecting : null} automaticAvailable={overview.state.value?.fishMcpAutomaticAvailable} onClose={() => setFishConnecting(null)} onConnected={changed} t={t} />}
    </div>
  }

  function ScopeEditor({ item, upstreams, accounts, users, groups, groupsPhase, onClose, onSaved, onDirtyChange, onPendingChange, canSubmit, saveRef, t }) {
    const formId = useId(), formRef = useRef(null)
    const [name, setName] = useState(item?.name ?? '')
    const [items, setItems] = useState(item?.items ?? [])
    const [userIds, setUserIds] = useState(item?.userIds ?? [])
    const [groupIds, setGroupIds] = useState(item?.groupIds ?? [])
    const [sourceId, setSourceId] = useState(upstreams[0]?.id ?? '')
    const [query, setQuery] = useState(''), [limit, setLimit] = useState(100)
    const [pending, setPending] = useState(false), [failed, setFailed] = useState(false)
    const afterSave = useEditorSaveRequest(formRef, saveRef, canSubmit, pending)
    const signature = JSON.stringify({ name, items, userIds, groupIds }), initial = useRef(signature)
    useLayoutEffect(() => { onDirtyChange(signature !== initial.current) }, [signature, onDirtyChange])
    useEffect(() => { if (!sourceId && upstreams.length) setSourceId(upstreams[0].id) }, [sourceId, upstreams])
    const source = upstreams.find(row => row.id === sourceId)
    const loraVersions = source?.provider === 'pixai' ? (source.pixaiLoraVersions ?? []).filter(item => item.available) : []
    const loraNames = new Map(loraVersions.map(item => [item.id, item.name]))
    const candidates = [...new Set([...(source?.models ?? []), ...loraVersions.map(item => item.id),
      ...(source && providerBrand(source) === 'deepseek' ? deepseekTools.map(row => row.id) : [])])]
    const needle = query.trim().toLocaleLowerCase()
    const available = candidates.filter(id => [id, source?.modelNames?.[id], loraNames.get(id), source && modelMetadata(source, id).name]
      .some(value => String(value ?? '').toLocaleLowerCase().includes(needle)))
    const selected = new Set(items.map(row => JSON.stringify([row.sourceId, row.model])))
    const userNames = new Map(users.map(user => [user.id, user.username]))
    const groupChoices = [...groups, ...groupIds.filter(id => !groups.some(group => group.id === id)).map(id => ({ id, name: id, disabled: true }))]
    function toggleModel(id, checked) {
      setItems(current => checked ? [...current, { sourceId, model: id }] : current.filter(row => row.sourceId !== sourceId || row.model !== id))
    }
    function reset() { const value = JSON.parse(initial.current); setName(value.name); setItems(value.items); setUserIds(value.userIds); setGroupIds(value.groupIds); setFailed(false) }
    async function submit(event) {
      event.preventDefault()
      if (pending || !canSubmit) return
      setPending(true); onPendingChange(true); setFailed(false)
      try {
        const result = await request('gateway/scopes' + (item ? '/' + encodeURIComponent(item.id) : ''), {
          method: item ? 'PUT' : 'POST', body: { name: name.trim(), items, userIds, ...(groupsPhase === 'ready' && { groupIds }) },
        })
        const action = afterSave.current; afterSave.current = null
        onDirtyChange(false); onSaved(result.scope); action?.()
      } catch { afterSave.current?.onFailure?.(); afterSave.current = null; setFailed(true) }
      finally { setPending(false); onPendingChange(false) }
    }
    return <form id={formId} ref={formRef} className="gateway-editor-page" onSubmit={submit}>
      <EditorToolbar formId={formId} pending={pending} canSubmit={canSubmit} dirty={signature !== initial.current} onClose={onClose} onReset={reset} t={t} />
      <div className="gateway-editor-scroll" tabIndex={0}><div className="gateway-form">
        <label><span><Layers size={16} aria-hidden="true" />{t('gatewayName')}</span><input required maxLength={100} value={name} onChange={event => setName(event.target.value)} /></label>
        <fieldset className="gateway-scope-fieldset"><legend>{t('gatewayScopeModels')} · {number(items.length, 'en')}</legend>
          <Select icon={Server} aria-label={t('gatewayUpstreams')} value={sourceId} onChange={event => { setSourceId(event.target.value); setQuery(''); setLimit(100) }}>
            {upstreams.map(row => <option value={row.id} key={row.id}>{row.name}</option>)}
          </Select>
          <label className="gateway-search"><Search size={16} aria-hidden="true" /><span className="model-services-sr-only">{t('modelSearch')}</span>
            <input type="search" placeholder={t('modelSearch')} value={query} onChange={event => { setQuery(event.target.value); setLimit(100) }} /></label>
          <div className="gateway-scope-choices" role="group" aria-label={t('gatewayScopeModels')}>{available.slice(0, limit).map(id =>
            <label key={id} className="gateway-check"><input type="checkbox" checked={selected.has(JSON.stringify([sourceId, id]))}
              onChange={event => toggleModel(id, event.target.checked)} /><span>{loraNames.has(id) ? 'LoRA · ' + loraNames.get(id) : source?.modelNames?.[id] ?? modelMetadata(source, id).name ?? id}</span>
              {(loraNames.has(id) || source?.modelNames?.[id] || modelMetadata(source, id).name) && <small>{id}</small>}</label>)}</div>
          {available.length > limit && <Button type="button" variant="ghost" onClick={() => setLimit(value => value + 100)}>{t('gatewayScopeMore')}</Button>}
          {items.length > 0 && <ul className="gateway-scope-selected">{items.map(row => {
            const owner = upstreams.find(entry => entry.id === row.sourceId)
            return <li key={JSON.stringify([row.sourceId, row.model])}><span>{owner?.name ?? row.sourceId} · {owner?.modelNames?.[row.model] ?? row.model}</span>
              <Button type="button" size="icon" variant="ghost" title={t('gatewayDelete')} aria-label={t('gatewayDelete') + ' · ' + row.model}
                onClick={() => setItems(current => current.filter(value => value.sourceId !== row.sourceId || value.model !== row.model))}><X size={16} aria-hidden="true" /></Button></li>
          })}</ul>}
        </fieldset>
        <fieldset className="gateway-scope-fieldset"><legend>{t('gatewayScopeUsers')}</legend>
          <div className="gateway-scope-choices">{accounts.map(account => <label key={account.userId} className="gateway-check">
            <input type="checkbox" checked={userIds.includes(account.userId)} onChange={event => setUserIds(current => event.target.checked ? [...current, account.userId] : current.filter(id => id !== account.userId))} />
            {userNames.get(account.userId) ?? account.userId}</label>)}</div>
        </fieldset>
        <fieldset className="gateway-scope-fieldset"><legend>{t('gatewayScopeGroups')}</legend>
          {groupsPhase === 'ready' ? <div className="gateway-scope-choices">{groupChoices.map(group => <label key={group.id} className="gateway-check">
            <input type="checkbox" checked={groupIds.includes(group.id)} disabled={group.disabled && !groupIds.includes(group.id)}
              onChange={event => setGroupIds(current => event.target.checked ? [...current, group.id] : current.filter(id => id !== group.id))} />
            {group.name}</label>)}</div> : <StatusMessage kind={groupsPhase === 'loading' ? 'info' : 'error'}>{t(groupsPhase === 'loading' ? 'gatewayLoading' : 'gatewayGroupsUnavailable')}</StatusMessage>}
        </fieldset>
        {failed && <StatusMessage kind="error">{t('gatewayWriteFailed')}</StatusMessage>}
      </div></div>
    </form>
  }

  function Scopes() {
    const { t, locale } = useTranslation(), navigation = useWorkspaceNavigation()
    const overview = read('gateway/overview'), ready = Boolean(overview.state.value?.available && overview.state.value?.canManage)
    const resource = read('gateway/scopes', ready), upstreams = read('gateway/upstreams', ready), accounts = read('gateway/accounts', ready), users = readUsers(ready), groups = readGroups(ready)
    const [query, setQuery] = useState(''), [editor, setEditor] = useState(() => new URLSearchParams(window.location.search).get('model-scope-editor'))
    const [editorSnapshot, setEditorSnapshot] = useState(null), [dirty, setDirty] = useState(false), [pending, setPending] = useState(false)
    const saveRef = useRef(null), guard = useFormGuard(Boolean(editor), dirty, pending, saveRef, navigation, t)
    const writable = ready && [resource, upstreams, accounts].every(value => value.state.phase === 'ready')
    const scopes = resource.state.value?.scopes ?? [], selected = scopes.find(row => row.id === editor) ?? (editorSnapshot?.id === editor ? editorSnapshot : null)
    function url(id) { const value = new URL(window.location.href); if (id) value.searchParams.set('model-scope-editor', id); else value.searchParams.delete('model-scope-editor'); return value.pathname + value.search + value.hash }
    function open(item) { const id = item?.id ?? 'new'; setEditorSnapshot(item ?? null); setEditor(id); setDirty(false); pushLocation(navigation, url(id)) }
    function close() { guard.ask(() => { setEditor(null); setDirty(false); pushLocation(navigation, url(null)) }) }
    const hasHostBreadcrumbs = useWorkspaceBreadcrumbs(editor ? [{ label: t(editor === 'new' ? 'gatewayAddScope' : 'gatewayEditScope') }] : [],
      { back: editor ? { label: t('gatewayScopes'), href: url(null), onActivate: close } : undefined })
    useEffect(() => {
      const sync = () => setEditor(new URLSearchParams(window.location.search).get('model-scope-editor'))
      window.addEventListener('popstate', sync); return () => window.removeEventListener('popstate', sync)
    }, [])
    useEffect(() => { if (navigation) setEditor(new URLSearchParams(navigation.search).get('model-scope-editor')) }, [navigation?.search])
    async function remove(item) { await request('gateway/scopes/' + encodeURIComponent(item.id), { method: 'DELETE' }); resource.refresh(); accounts.refresh() }
    if (editor) return <div className="gateway-page gateway-resource-page">
      {!hasHostBreadcrumbs && <PageToolbar><Button type="button" size="icon" variant="ghost" onClick={close} aria-label={t('gatewayScopes')}><ArrowLeft size={19} /></Button></PageToolbar>}
      <SectionStatus overview={overview} resource={resource} t={t} />
      {(editor === 'new' || selected) && <ScopeEditor key={editor} item={editor === 'new' ? null : selected}
        upstreams={upstreams.state.value?.upstreams ?? []} accounts={accounts.state.value?.accounts ?? []} users={users.state.value ?? []}
        groups={groups.state.value ?? []} groupsPhase={groups.state.phase}
        onClose={close} onSaved={() => { setEditor(null); setDirty(false); pushLocation(navigation, url(null)); resource.refresh(); accounts.refresh() }}
        onDirtyChange={setDirty} onPendingChange={setPending} canSubmit={writable} saveRef={saveRef} t={t} />}{guard.dialog}
    </div>
    const items = filtered(scopes, query, item => [item.name])
    return <div className="gateway-page gateway-resource-page">
      <PageToolbar align="end" className="gateway-toolbar gateway-header-actions">
        {writable && <Button type="button" size="icon" variant="ghost" onClick={() => open(null)} title={t('gatewayAddScope')} aria-label={t('gatewayAddScope')}><Plus size={19} /></Button>}
        <SearchBox label={t('gatewayScopes')} value={query} onChange={setQuery} />
      </PageToolbar>
      <SectionStatus overview={overview} resource={resource} t={t} />
      {resource.state.value && (!items.length ? <Empty icon={Layers} title={t(query ? 'gatewayNoMatches' : 'gatewayScopeEmpty')} detail="" /> :
        <ul className="gateway-cards" tabIndex={0}>{items.map(item => <GatewayRow key={item.id} item={item} card t={t}
          onEdit={writable ? open : undefined} onDelete={writable ? remove : undefined}
          deleteLabel={t('gatewayDeleteScope')} deleteDetail={t('gatewayDeleteScopeDetail')}>
          <button type="button" className="gateway-upstream-link" onClick={() => open(item)}>
            <div className="gateway-upstream-header"><span className="gateway-item-icon"><Layers size={19} aria-hidden="true" /></span>
              <div className="gateway-upstream-title"><strong>{item.name}</strong></div></div>
            <div className="gateway-item-meta">{t('gatewayScopeCount', { count: number(item.items.length, locale) })} · {t('gatewayScopeUsersCount', { count: number(item.userIds.length, locale) })}</div>
          </button>
        </GatewayRow>)}</ul>)}
    </div>
  }

  function GroupQuotaEditor({ item, groups, onClose, onSaved, onDirtyChange, onPendingChange, canSubmit, saveRef, t }) {
    const formId = useId(), formRef = useRef(null)
    const [groupId, setGroupId] = useState(item?.groupId ?? '')
    const [priority, setPriority] = useState(String(item?.priority ?? 0))
    const [period, setPeriod] = useState(item?.period ?? 'monthly')
    const [timeZone, setTimeZone] = useState(item?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC')
    const [enabled, setEnabled] = useState(item?.enabled ?? true)
    const quotaKeys = ['quotaTokens', 'quotaImages', 'quotaVideoSeconds', 'quotaAudioRequests', 'quotaToolRequests']
    const [values, setValues] = useState(() => Object.fromEntries(quotaKeys.map(key => [key, item ? item[key] == null ? '' : String(item[key]) : '0'])))
    const [pending, setPending] = useState(false), [failure, setFailure] = useState('')
    const afterSave = useEditorSaveRequest(formRef, saveRef, canSubmit, pending)
    const signature = JSON.stringify({ groupId, priority, period, timeZone, enabled, values }), initial = useRef(signature)
    useLayoutEffect(() => { onDirtyChange(signature !== initial.current) }, [signature, onDirtyChange])
    function reset() {
      const value = JSON.parse(initial.current)
      setGroupId(value.groupId); setPriority(value.priority); setPeriod(value.period); setTimeZone(value.timeZone)
      setEnabled(value.enabled); setValues(value.values); setFailure('')
    }
    async function submit(event) {
      event.preventDefault()
      if (pending || !canSubmit) return
      const rank = Number(priority), quotas = Object.fromEntries(quotaKeys.map(key => [key, values[key] === '' ? null : Number(values[key])]))
      if (priority === '' || !Number.isSafeInteger(rank) || rank < 0 ||
          Object.values(quotas).some(value => value !== null && (!Number.isSafeInteger(value) || value < 0))) {
        afterSave.current?.onFailure?.(); afterSave.current = null; setFailure('gatewayInvalidQuota'); return
      }
      setPending(true); onPendingChange(true); setFailure('')
      try {
        const result = await request('gateway/group-policies' + (item ? '/' + encodeURIComponent(item.groupId) : ''), {
          method: item ? 'PUT' : 'POST', body: { groupId, priority: rank, enabled, period, timeZone: timeZone.trim(), ...quotas },
        })
        const action = afterSave.current; afterSave.current = null
        onDirtyChange(false); onSaved(result.policy); action?.()
      } catch { afterSave.current?.onFailure?.(); afterSave.current = null; setFailure('gatewayWriteFailed') }
      finally { setPending(false); onPendingChange(false) }
    }
    const quotaField = (key, label) => <div className="gateway-field" key={key}>
      <div className="gateway-field-heading"><label htmlFor={formId + '-' + key}><Activity size={16} aria-hidden="true" />{t(label)}</label>
        <FieldHelp label={t(label)} text={t('gatewayGroupQuotaHint')} t={t} /></div>
      <input id={formId + '-' + key} type="number" inputMode="numeric" min="0" step="1" max={Number.MAX_SAFE_INTEGER} value={values[key]}
        onChange={event => setValues(current => ({ ...current, [key]: event.target.value }))} /></div>
    return <form id={formId} ref={formRef} className="gateway-editor-page" onSubmit={submit}>
      <EditorToolbar formId={formId} pending={pending} canSubmit={canSubmit} dirty={signature !== initial.current} onClose={onClose} onReset={reset} t={t} />
      <div className="gateway-editor-scroll" tabIndex={0}><div className="gateway-form">
        <label><span><icons.Users size={16} aria-hidden="true" />{t('gatewayGroup')}</span>
          <Select icon={icons.Users} aria-label={t('gatewayGroup')} required value={groupId} disabled={Boolean(item)} onChange={event => setGroupId(event.target.value)}>
            <option value="">{t('gatewaySelectGroup')}</option>{groups.filter(group => !group.disabled || group.id === groupId).map(group =>
              <option value={group.id} key={group.id}>{group.name}</option>)}
          </Select></label>
        <label><span><Layers size={16} aria-hidden="true" />{t('gatewayPriority')}</span>
          <input type="number" inputMode="numeric" min="0" step="1" required value={priority} onChange={event => setPriority(event.target.value)} /></label>
        <label><span><Clock size={16} aria-hidden="true" />{t('gatewayPeriod')}</span>
          <Select icon={Clock} aria-label={t('gatewayPeriod')} value={period} onChange={event => setPeriod(event.target.value)}>
            <option value="monthly">{t('gatewayMonthly')}</option><option value="lifetime">{t('gatewayLifetime')}</option>
          </Select></label>
        {period === 'monthly' && <label><span><Globe size={16} aria-hidden="true" />{t('gatewayTimeZone')}</span>
          <input required value={timeZone} onChange={event => setTimeZone(event.target.value)} placeholder="Asia/Shanghai" /></label>}
        {quotaField('quotaTokens', 'gatewayQuota')}{quotaField('quotaImages', 'gatewayImageQuota')}
        {quotaField('quotaVideoSeconds', 'gatewayVideoQuota')}{quotaField('quotaAudioRequests', 'gatewayAudioQuota')}
        {quotaField('quotaToolRequests', 'gatewayToolQuota')}
        <label className="gateway-check">{ui.Switch ? <ui.Switch checked={enabled} onCheckedChange={setEnabled} aria-label={t('gatewayEnabled')} /> :
          <input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)} />}{t('gatewayEnabled')}</label>
        {failure && <StatusMessage kind="error">{t(failure)}</StatusMessage>}
      </div></div>
    </form>
  }

  function GroupQuotas() {
    const { t, locale } = useTranslation(), navigation = useWorkspaceNavigation()
    const overview = read('gateway/overview'), ready = Boolean(overview.state.value?.available && overview.state.value?.canManage)
    const resource = read('gateway/group-policies', ready), groups = readGroups(ready)
    const [query, setQuery] = useState(''), [editor, setEditor] = useState(() => new URLSearchParams(window.location.search).get('model-group-quota-editor'))
    const [editorSnapshot, setEditorSnapshot] = useState(null), [dirty, setDirty] = useState(false), [pending, setPending] = useState(false)
    const saveRef = useRef(null), guard = useFormGuard(Boolean(editor), dirty, pending, saveRef, navigation, t)
    const policies = resource.state.value?.policies ?? [], selected = policies.find(row => row.groupId === editor) ??
      (editorSnapshot?.groupId === editor ? editorSnapshot : null)
    const writable = ready && overview.state.phase === 'ready' && resource.state.phase === 'ready' && groups.state.phase === 'ready'
    const groupNames = new Map((groups.state.value ?? []).map(group => [group.id, group.name]))
    function url(id) {
      const value = new URL(window.location.href)
      if (id) value.searchParams.set('model-group-quota-editor', id); else value.searchParams.delete('model-group-quota-editor')
      return value.pathname + value.search + value.hash
    }
    function open(item) { const id = item?.groupId ?? 'new'; setEditorSnapshot(item ?? null); setEditor(id); setDirty(false); pushLocation(navigation, url(id)) }
    function close() { guard.ask(() => { setEditor(null); setDirty(false); pushLocation(navigation, url(null)) }) }
    const hasHostBreadcrumbs = useWorkspaceBreadcrumbs(editor ? [{ label: t(editor === 'new' ? 'gatewayAddGroupQuota' : 'gatewayEditGroupQuota') }] : [],
      { back: editor ? { label: t('gatewayGroupQuotas'), href: url(null), onActivate: close } : undefined })
    useEffect(() => {
      const sync = () => setEditor(new URLSearchParams(window.location.search).get('model-group-quota-editor'))
      window.addEventListener('popstate', sync); return () => window.removeEventListener('popstate', sync)
    }, [])
    useEffect(() => { if (navigation) setEditor(new URLSearchParams(navigation.search).get('model-group-quota-editor')) }, [navigation?.search])
    async function remove(item) { await request('gateway/group-policies/' + encodeURIComponent(item.groupId), { method: 'DELETE' }); resource.refresh() }
    if (editor) return <div className="gateway-page gateway-resource-page">
      {!hasHostBreadcrumbs && <PageToolbar><Button type="button" size="icon" variant="ghost" onClick={close} aria-label={t('gatewayGroupQuotas')}><ArrowLeft size={19} /></Button></PageToolbar>}
      <SectionStatus overview={overview} resource={resource} t={t} />
      {groups.state.phase === 'unavailable' && <StatusMessage kind="error">{t('gatewayGroupsUnavailable')}</StatusMessage>}
      {(editor === 'new' || selected) && <GroupQuotaEditor key={editor} item={editor === 'new' ? null : selected}
        groups={(groups.state.value ?? []).filter(group => group.id === selected?.groupId || !policies.some(policy => policy.groupId === group.id))}
        onClose={close} onSaved={() => { setEditor(null); setDirty(false); pushLocation(navigation, url(null)); resource.refresh() }}
        onDirtyChange={setDirty} onPendingChange={setPending} canSubmit={writable} saveRef={saveRef} t={t} />}{guard.dialog}
    </div>
    const items = filtered(policies, query, item => [groupNames.get(item.groupId), item.groupId])
    return <div className="gateway-page gateway-resource-page">
      <PageToolbar align="end" className="gateway-toolbar gateway-header-actions">
        {writable && <Button type="button" size="icon" variant="ghost" onClick={() => open(null)} title={t('gatewayAddGroupQuota')} aria-label={t('gatewayAddGroupQuota')}><Plus size={19} /></Button>}
        <SearchBox label={t('gatewayGroupQuotas')} value={query} onChange={setQuery} />
      </PageToolbar>
      <SectionStatus overview={overview} resource={resource} t={t} />
      {groups.state.phase === 'unavailable' && <StatusMessage kind="error">{t('gatewayGroupsUnavailable')}</StatusMessage>}
      {resource.state.value && (!items.length ? <Empty icon={icons.Users} title={t(query ? 'gatewayNoMatches' : 'gatewayNoGroupQuotas')} detail="" /> :
        <ul className="gateway-cards" tabIndex={0}>{items.map(item => <GatewayRow key={item.groupId} item={{ ...item, id: item.groupId, name: groupNames.get(item.groupId) ?? item.groupId }} card t={t}
          onEdit={writable ? () => open(item) : undefined} onDelete={writable ? () => remove(item) : undefined}
          deleteLabel={t('gatewayGroupQuotaRemove')} deleteDetail={t('gatewayGroupQuotaRemoveDetail')}>
          <button type="button" className="gateway-upstream-link" onClick={() => open(item)}>
            <div className="gateway-upstream-header"><span className="gateway-item-icon"><icons.Users size={19} aria-hidden="true" /></span>
              <div className="gateway-upstream-title"><strong>{groupNames.get(item.groupId) ?? item.groupId}</strong>
                <span className="gateway-badge" data-enabled={item.enabled}>{t(item.enabled ? 'gatewayEnabledState' : 'gatewayDisabledState')}</span></div></div>
            <div className="gateway-item-meta">{t('gatewayPriority')}: {number(item.priority, locale)} · {t(item.period === 'monthly' ? 'gatewayMonthly' : 'gatewayLifetime')}</div>
          </button>
        </GatewayRow>)}</ul>)}
    </div>
  }

  function AccountEditor({ item, users, onClose, onSaved, onDirtyChange, onPendingChange, canSubmit, saveRef, t }) {
    const formId = useId()
    const formRef = useRef(null), modelsId = useId()
    const [userId, setUserId] = useState(item?.userId ?? '')
    const [allModels, setAllModels] = useState(item ? item.models === null : true)
    const [models, setModels] = useState((item?.models ?? []).join('\n'))
    const [period, setPeriod] = useState(item?.period ?? 'monthly')
    const [timeZone, setTimeZone] = useState(item?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC')
    const quotaValue = key => {
      const value = item?.quotaOverrides && Object.hasOwn(item.quotaOverrides, key) ? item.quotaOverrides[key] : item?.[key]
      return value == null ? '' : String(value)
    }
    const [tokens, setTokens] = useState(() => quotaValue('quotaTokens'))
    const [images, setImages] = useState(() => quotaValue('quotaImages'))
    const [seconds, setSeconds] = useState(() => quotaValue('quotaVideoSeconds'))
    const [audio, setAudio] = useState(() => quotaValue('quotaAudioRequests'))
    const [tools, setTools] = useState(() => quotaValue('quotaToolRequests'))
    const quotaKeys = ['quotaTokens', 'quotaImages', 'quotaVideoSeconds', 'quotaAudioRequests', 'quotaToolRequests']
    const [quotaModes, setQuotaModes] = useState(() => Object.fromEntries(quotaKeys.map(key => {
      if (!item) return [key, 'inherit']
      if (item.quotaOverrides && !Object.hasOwn(item.quotaOverrides, key)) return [key, 'inherit']
      const value = item.quotaOverrides ? item.quotaOverrides[key] : item[key] ?? null
      return [key, value === null ? 'unlimited' : 'custom']
    })))
    const [enabled, setEnabled] = useState(item?.enabled ?? true)
    const [pending, setPending] = useState(false)
    const afterSave = useEditorSaveRequest(formRef, saveRef, canSubmit, pending)
    const [failed, setFailed] = useState('')
    const signature = JSON.stringify({ userId, allModels, models, period, timeZone, tokens, images, seconds, audio, tools, enabled, quotaModes })
    const initial = useRef(signature)
    useLayoutEffect(() => { onDirtyChange(signature !== initial.current) }, [signature, onDirtyChange])
    function reset() {
      const value = JSON.parse(initial.current)
      setUserId(value.userId); setAllModels(value.allModels); setModels(value.models); setPeriod(value.period); setTimeZone(value.timeZone)
      setTokens(value.tokens); setImages(value.images); setSeconds(value.seconds); setAudio(value.audio); setEnabled(value.enabled); setFailed('')
      setTools(value.tools)
      setQuotaModes(value.quotaModes)
    }
    async function submit(event) {
      event.preventDefault()
      if (pending || !canSubmit) return
      const values = [tokens, images, seconds, audio, tools].map(value => value === '' ? null : Number(value))
      if (values.some((value, index) => quotaModes[quotaKeys[index]] === 'custom' && (value === null || !Number.isSafeInteger(value) || value < 0))) {
        afterSave.current?.onFailure?.(); afterSave.current = null; setFailed('gatewayInvalidQuota'); return
      }
      const quotaOverrides = Object.fromEntries(quotaKeys.flatMap((key, index) => quotaModes[key] === 'inherit' ? [] :
        [[key, quotaModes[key] === 'unlimited' ? null : values[index]]]))
      const body = { userId, enabled, period, timeZone: timeZone.trim(), models: allModels ? null : [...new Set(models.split(/[\n,]/).map(value => value.trim()).filter(Boolean))],
        quotaTokens: values[0], quotaImages: values[1], quotaVideoSeconds: values[2], quotaAudioRequests: values[3], quotaToolRequests: values[4], quotaOverrides }
      setPending(true); onPendingChange(true); setFailed('')
      try {
        const result = await request('gateway/accounts' + (item ? '/' + encodeURIComponent(item.userId) : ''), { method: item ? 'PUT' : 'POST', body })
        const action = afterSave.current; afterSave.current = null
        onDirtyChange(false); onSaved(result.account); action?.()
      } catch (error) { afterSave.current?.onFailure?.(); afterSave.current = null; setFailed(error?.code === 'quota_period_in_use' ? 'gatewayQuotaPeriodInUse' : 'gatewayWriteFailed') } finally { setPending(false); onPendingChange(false) }
    }
    const quotaField = (key, label, value, change) => <div className="gateway-field" key={key}>
      <div className="gateway-field-heading"><label htmlFor={formId + '-' + key}><Activity size={16} aria-hidden="true" />{t(label)}</label></div>
      <div className="gateway-quota-choice"><Select id={formId + '-' + key} icon={Activity} aria-label={t(label) + ' · ' + t('gatewayQuotaMode')}
        value={quotaModes[key]} onChange={event => setQuotaModes(current => ({ ...current, [key]: event.target.value }))}>
        <option value="inherit">{t('gatewayQuotaInherit')}</option><option value="unlimited">{t('gatewayUnlimited')}</option>
        <option value="custom">{t('gatewayQuotaCustom')}</option>
      </Select>{quotaModes[key] === 'custom' && <input id={formId + '-' + key + '-value'} aria-label={t(label)}
        type="number" inputMode="numeric" min="0" step="1" max={Number.MAX_SAFE_INTEGER} required value={value} onChange={event => change(event.target.value)} />}</div>
    </div>
    return <form id={formId} ref={formRef} className="gateway-editor-page" onSubmit={submit}>
      <EditorToolbar formId={formId} pending={pending} canSubmit={canSubmit} dirty={signature !== initial.current} onClose={onClose} onReset={reset} t={t} />
      <div className="gateway-editor-scroll" tabIndex={0}><div className="gateway-form">
          <label><span><Shield size={16} aria-hidden="true" />{t('gatewayUser')}</span>
            {users?.length ? <Select icon={Shield} aria-label={t('gatewayUser')} value={userId} disabled={Boolean(item)} onChange={event => setUserId(event.target.value)}>
              <option value="">{t('gatewaySelectUser')}</option>{users.map(user => <option key={user.id} value={user.id} disabled={user.disabled}>
                {user.username}{user.kind === 'service' ? ' · ' + t('gatewayServiceIdentity') : ''}</option>)}
            </Select> : <input required value={userId} disabled={Boolean(item)} aria-label={t('gatewayUserId')} onChange={event => setUserId(event.target.value)} />}
          </label>
          <label className="gateway-check"><input type="checkbox" checked={allModels} onChange={event => setAllModels(event.target.checked)} />{t('gatewayAllModels')}</label>
          {!allModels && <div className="gateway-field"><div className="gateway-field-heading"><label htmlFor={modelsId}><Layers size={16} aria-hidden="true" />{t('gatewayAllowedModels')}</label>
            <FieldHelp label={t('gatewayAllowedModels')} text={t('gatewayAllowedModelsHint')} t={t} /></div>
            <textarea id={modelsId} rows={4} value={models} onChange={event => setModels(event.target.value)} /></div>}
          <label><span><Clock size={16} aria-hidden="true" />{t('gatewayPeriod')}</span>
            <Select icon={Clock} aria-label={t('gatewayPeriod')} value={period} onChange={event => setPeriod(event.target.value)}>
              <option value="monthly">{t('gatewayMonthly')}</option><option value="lifetime">{t('gatewayLifetime')}</option>
            </Select></label>
          {period === 'monthly' && <label><span><Globe size={16} aria-hidden="true" />{t('gatewayTimeZone')}</span>
            <input required value={timeZone} onChange={event => setTimeZone(event.target.value)} placeholder="Asia/Shanghai" /></label>}
          {quotaField('quotaTokens', 'gatewayQuota', tokens, setTokens)}{quotaField('quotaImages', 'gatewayImageQuota', images, setImages)}
          {quotaField('quotaVideoSeconds', 'gatewayVideoQuota', seconds, setSeconds)}{quotaField('quotaAudioRequests', 'gatewayAudioQuota', audio, setAudio)}
          {quotaField('quotaToolRequests', 'gatewayToolQuota', tools, setTools)}
          <label className="gateway-check"><input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)} />{t('gatewayEnabled')}</label>
          {failed && <StatusMessage kind="error">{t(failed)}</StatusMessage>}
      </div></div>
    </form>
  }

  function Accounts() {
    const { t, locale } = useTranslation()
    const navigation = useWorkspaceNavigation()
    const overview = read('gateway/overview')
    const ready = Boolean(overview.state.value?.available && overview.state.value?.canManage)
    const resource = read('gateway/accounts', ready)
    const scopeResource = read('gateway/scopes', ready)
    const users = readUsers(ready)
    const [query, setQuery] = useState('')
    const [selectedId, setSelectedId] = useState(() => new URL(window.location.href).searchParams.get('model-account'))
    const [editor, setEditor] = useState(() => new URL(window.location.href).searchParams.get('model-account-editor'))
    const [editorOrigin, setEditorOrigin] = useState(() => new URL(window.location.href).searchParams.get('model-account-editor-from'))
    const [editorDirty, setEditorDirty] = useState(false)
    const [editorPending, setEditorPending] = useState(false)
    const [editorSnapshot, setEditorSnapshot] = useState(null)
    const [optimistic, setOptimistic] = useState(null)
    const [menuOpen, setMenuOpen] = useState(false)
    const editorWasAuthorized = useRef(false)
    const authorizedUsers = users.state.phase === 'ready' ? users.state.value ?? [] : []
    const userNames = new Map(authorizedUsers.map(user => [user.id, user.username]))
    const activeUsers = new Map(authorizedUsers.map(user => [user.id, user]))
    const avatarsAllowed = ready && overview.state.phase === 'ready' && resource.state.phase === 'ready' && users.state.phase === 'ready'
    const data = resource.state.value
    const items = filtered(data?.accounts ?? [], query, item => [item.userId, userNames.get(item.userId)])
    const writable = ready && overview.state.phase === 'ready' && resource.state.phase === 'ready'
    if (data) editorWasAuthorized.current = true
    const selected = data?.accounts?.find(item => item.userId === selectedId) ?? (optimistic?.userId === selectedId ? optimistic : null)
    const selectedName = userNames.get(selectedId) ?? selectedId
    const saveRef = useRef(null)
    const guard = useFormGuard(Boolean(editor), editorDirty, editorPending, saveRef, navigation, t)
    useFocusAfterEditor(Boolean(editor), Boolean(selectedId), '.gateway-add-account',
      editorOrigin === 'list' ? editorSnapshot?.userId : null)
    const statusIcon = useCallback(props => <span {...props} className={['gateway-breadcrumb-provider', props.className].filter(Boolean).join(' ')}
      data-enabled={selected?.enabled ? 'true' : 'false'}><Shield size={19} aria-hidden="true" /><span className="gateway-breadcrumb-status" /></span>,
      [selected?.enabled])
    const accountCrumb = { label: selectedName ?? t('gatewayAccountDetail'), ...(selected && {
      icon: statusIcon, ariaLabel: t('modelStatusLabel', { name: selectedName, status: t(selected.enabled ? 'gatewayEnabledState' : 'gatewayDisabledState') }) }) }
    const hasHostBreadcrumbs = useWorkspaceBreadcrumbs(
      editor === 'new' ? [{ label: t('gatewayAddAccount') }] : editor === 'edit' ?
        [{ ...accountCrumb, href: accountUrl(selectedId), onActivate: event => { event?.preventDefault(); leaveEditorTo(selectedId) } },
          { label: t('gatewayEditAccount') }] : selectedId ? [accountCrumb] : [],
      { back: editor ? { label: t(editor === 'new' || editorOrigin === 'list' ? 'gatewayBackAccounts' : 'gatewayBackAccountDetail'), href: editorBackUrl(), onActivate: leaveEditor } :
        selectedId ? { label: t('gatewayBackAccounts'), href: accountUrl(null), onActivate: event => navigateAccount(event, null) } : undefined,
        root: editor ? { href: accountUrl(null), onActivate: event => { event?.preventDefault(); leaveEditorTo(null) } } : undefined },
    )
    useEffect(() => {
      const sync = () => { const url = new URL(window.location.href); setSelectedId(url.searchParams.get('model-account'))
        setEditor(url.searchParams.get('model-account-editor')); setEditorOrigin(url.searchParams.get('model-account-editor-from')) }
      window.addEventListener('popstate', sync)
      return () => window.removeEventListener('popstate', sync)
    }, [])
    useEffect(() => {
      if (!navigation) return
      const params = new URLSearchParams(navigation.search)
      setSelectedId(params.get('model-account')); setEditor(params.get('model-account-editor')); setEditorOrigin(params.get('model-account-editor-from'))
    }, [navigation?.search])
    useEffect(() => { if (editor === 'edit' && selected && editorSnapshot?.userId !== selected.userId) setEditorSnapshot(selected) },
      [editor, selected?.userId, editorSnapshot?.userId])
    function accountUrl(id, mode, from) {
      const url = new URL(window.location.href)
      if (id) url.searchParams.set('model-account', id); else url.searchParams.delete('model-account')
      if (mode) url.searchParams.set('model-account-editor', mode); else url.searchParams.delete('model-account-editor')
      if (mode && from) url.searchParams.set('model-account-editor-from', from); else url.searchParams.delete('model-account-editor-from')
      return url.pathname + url.search + url.hash
    }
    function editorBackUrl() { return accountUrl(editor === 'new' || editorOrigin === 'list' ? null : selectedId) }
    function navigateAccount(event, id) {
      if (event && (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) return
      event?.preventDefault(); pushLocation(navigation, accountUrl(id)); setSelectedId(id); setEditor(null)
    }
    function openEditor(item) {
      const id = item?.userId ?? null, mode = id ? 'edit' : 'new'
      const from = id && selectedId === id ? 'detail' : 'list'
      pushLocation(navigation, accountUrl(id, mode, from))
      setSelectedId(id); setEditor(mode); setEditorOrigin(from); setEditorSnapshot(item ?? null); setEditorDirty(false)
    }
    function leaveEditorTo(id) {
      guard.ask(() => {
        pushLocation(navigation, accountUrl(id)); setSelectedId(id); setEditor(null); setEditorDirty(false) })
    }
    function leaveEditor() { leaveEditorTo(editor === 'new' || editorOrigin === 'list' ? null : selectedId) }
    function saved(item) {
      const id = editor === 'edit' && editorOrigin === 'list' ? null : item?.userId ?? selectedId
      if (item) setOptimistic(item)
      pushLocation(navigation, accountUrl(id)); setSelectedId(id); setEditor(null); setEditorDirty(false)
      resource.refresh(); overview.refresh()
    }
    const quotaLimit = (account, field) => {
      if (account?.effectiveQuotas) return Object.hasOwn(account.effectiveQuotas, field) ? account.effectiveQuotas[field] : undefined
      if (account?.quotaOverrides) return Object.hasOwn(account.quotaOverrides, field) ? account.quotaOverrides[field] : undefined
      return account?.[field] ?? null
    }
    const quota = (used, limit) => number(used, locale) + ' / ' +
      (limit === undefined ? t('gatewayQuotaUnconfigured') : limit === null ? t('gatewayUnlimited') : number(limit, locale))
    if (editor === 'new' || editor === 'edit') return <div className="gateway-page gateway-resource-page">
      {!hasHostBreadcrumbs && <PageToolbar className="gateway-toolbar"><Button asChild type="button" size="icon" variant="ghost">
        <a href={editorBackUrl()} onClick={event => { event.preventDefault(); leaveEditor() }}
          aria-label={t(editor === 'new' || editorOrigin === 'list' ? 'gatewayBackAccounts' : 'gatewayBackAccountDetail')}>
          <ArrowLeft size={19} aria-hidden="true" /></a></Button></PageToolbar>}
      <SectionStatus overview={overview} resource={resource} t={t} />
      {(editor === 'new' && editorWasAuthorized.current || editor === 'edit' && (selected || editorSnapshot?.userId === selectedId)) &&
        <AccountEditor key={editor === 'new' ? 'new' : selectedId} item={editor === 'edit' ? selected ?? editorSnapshot : null}
          users={authorizedUsers} onClose={leaveEditor} onSaved={saved} saveRef={saveRef} onDirtyChange={setEditorDirty}
          onPendingChange={setEditorPending} canSubmit={Boolean(writable)} t={t} />}
      {guard.dialog}
    </div>
    if (selectedId) return <div className="gateway-page gateway-resource-page">
      {!hasHostBreadcrumbs && <PageToolbar className="gateway-toolbar"><Button asChild type="button" size="icon" variant="ghost">
        <a href={accountUrl(null)} onClick={event => navigateAccount(event, null)} aria-label={t('gatewayBackAccounts')}><ArrowLeft size={19} aria-hidden="true" /></a>
      </Button></PageToolbar>}
      {selected && writable && <PageToolbar align="end" className="gateway-toolbar gateway-header-actions">
        <GatewayActions item={{ ...selected, name: selectedName }} onEdit={openEditor} t={t} type="account"
          open={menuOpen} setOpen={setMenuOpen} className="gateway-detail-actions" />
      </PageToolbar>}
      <SectionStatus overview={overview} resource={resource} t={t} />
      {data && (selected ? <div className="gateway-detail-scroll" tabIndex={0}>
        {selected.quotaPolicyStatus && selected.quotaPolicyStatus !== 'ready' && <StatusMessage kind="error">
          {t(selected.quotaPolicyStatus === 'conflict' ? 'gatewayQuotaConflict' : 'gatewayQuotaUnavailable')}</StatusMessage>}
        <dl className="gateway-detail-properties gateway-account-properties">
          <div><dt><Layers size={16} aria-hidden="true" />{t('gatewayScopes')}</dt><dd>{selected.scopeIds === null ? t('gatewayLegacyAuthorization') :
            selected.scopeIds?.length ? selected.scopeIds.map(id => scopeResource.state.value?.scopes?.find(scope => scope.id === id)?.name ?? id).join('、') : t('gatewayNoScopes')}</dd></div>
          <div><dt><Layers size={16} aria-hidden="true" />{t('gatewayAllowedModels')}</dt>
            <dd>{selected.models === null ? t('gatewayAllModels') : selected.models?.length ? selected.models.join('、') : t('gatewayNoModels')}</dd></div>
          <div><dt><Clock size={16} aria-hidden="true" />{t('gatewayPeriod')}</dt><dd>{t(selected.period === 'monthly' ? 'gatewayMonthly' : 'gatewayLifetime')}{selected.period === 'monthly' && selected.timeZone ? ' · ' + selected.timeZone : ''}</dd></div>
          <div><dt><Activity size={16} aria-hidden="true" />{t('gatewayQuota')}</dt><dd>{quota(selected.usage?.usedTokens, quotaLimit(selected, 'quotaTokens'))}</dd></div>
          <div><dt><Activity size={16} aria-hidden="true" />{t('gatewayImageQuota')}</dt><dd>{quota(selected.usage?.images, quotaLimit(selected, 'quotaImages'))}</dd></div>
          <div><dt><Activity size={16} aria-hidden="true" />{t('gatewayVideoQuota')}</dt><dd>{quota(selected.usage?.videoSeconds, quotaLimit(selected, 'quotaVideoSeconds'))}</dd></div>
          <div><dt><Activity size={16} aria-hidden="true" />{t('gatewayAudioQuota')}</dt><dd>{quota(selected.usage?.audioRequests, quotaLimit(selected, 'quotaAudioRequests'))}</dd></div>
          <div><dt><Activity size={16} aria-hidden="true" />{t('gatewayToolQuota')}</dt><dd>{quota(selected.usage?.toolRequests, quotaLimit(selected, 'quotaToolRequests'))}</dd></div>
        </dl>
      </div> : <Empty icon={Shield} title={t('gatewayNoMatches')} detail="" />)}
    </div>
    return <div className="gateway-page gateway-resource-page">
      <PageToolbar className="gateway-toolbar"><SearchBox label={t('gatewayUser')} value={query} onChange={setQuery} />
        {writable && <Button type="button" size="icon" className="gateway-add-account" onClick={() => openEditor(null)} aria-label={t('gatewayAddAccount')} title={t('gatewayAddAccount')}>
          <Plus size={19} aria-hidden="true" /></Button>}</PageToolbar>
      <SectionStatus overview={overview} resource={resource} t={t} />
      {data && (!items.length ? <Empty icon={Shield} title={t(query ? 'gatewayNoMatches' : 'gatewayNoAccounts')} detail="">
        {writable && !query && <Button type="button" onClick={() => openEditor(null)}><Plus size={17} aria-hidden="true" />{t('gatewayAddAccount')}</Button>}</Empty> :
        <ul className="gateway-cards gateway-account-cards" tabIndex={0}>{items.map(item => <GatewayRow card key={item.userId} item={{ ...item, name: userNames.get(item.userId) ?? item.userId }}
          onEdit={writable ? openEditor : undefined} t={t}>
          <a className="gateway-upstream-link" href={accountUrl(item.userId)} onClick={event => navigateAccount(event, item.userId)}
            aria-label={t('gatewayViewAccount', { name: userNames.get(item.userId) ?? item.userId }) + ' · ' +
              t(item.enabled ? 'gatewayEnabledState' : 'gatewayDisabledState')}>
            <div className="gateway-upstream-header"><AccountAvatar item={item} user={activeUsers.get(item.userId)} allowed={avatarsAllowed} t={t} />
              <div className="gateway-upstream-title"><strong title={userNames.get(item.userId) ?? item.userId}>{userNames.get(item.userId) ?? item.userId}</strong></div></div>
            <div className="gateway-upstream-content"><p>{t('gatewayQuotaSummary', { used: number(item.usage?.usedTokens, locale),
              quota: quotaLimit(item, 'quotaTokens') === undefined ? t('gatewayQuotaUnconfigured') :
                quotaLimit(item, 'quotaTokens') === null ? t('gatewayUnlimited') : number(quotaLimit(item, 'quotaTokens'), locale) })}
              <span className="gateway-quota-period"> · {t(item.period === 'monthly' ? 'gatewayMonthly' : 'gatewayLifetime')}</span></p></div>
          </a>
        </GatewayRow>)}</ul>)}
    </div>
  }

  function KeyEditor({ item, accounts, users, isManager, onClose, onSaved, onCreated, onDirtyChange, onPendingChange, canSubmit, saveRef, t }) {
    const formId = useId()
    const formRef = useRef(null), quotaId = useId()
    const [name, setName] = useState(item?.name ?? '')
    const [quota, setQuota] = useState(item?.quotaTokens == null ? '' : String(item.quotaTokens))
    const [ownerId, setOwnerId] = useState(item?.ownerId ?? '')
    const [enabled, setEnabled] = useState(item?.enabled ?? true)
    const [pending, setPending] = useState(false)
    const afterSave = useEditorSaveRequest(formRef, saveRef, canSubmit, pending)
    const [failure, setFailure] = useState('')
    const signature = JSON.stringify({ name, quota, ownerId, enabled })
    const initial = useRef(signature)
    useLayoutEffect(() => { onDirtyChange(signature !== initial.current) }, [signature, onDirtyChange])
    function reset() { const value = JSON.parse(initial.current); setName(value.name); setQuota(value.quota); setOwnerId(value.ownerId); setEnabled(value.enabled); setFailure('') }
    async function submit(event) {
      event.preventDefault()
      if (pending || !canSubmit) return
      const quotaTokens = quota === '' ? null : Number(quota)
      if (quotaTokens !== null && (!Number.isSafeInteger(quotaTokens) || quotaTokens < 0)) { afterSave.current?.onFailure?.(); afterSave.current = null; setFailure('gatewayInvalidQuota'); return }
      const body = isManager ? { name: name.trim(), quotaTokens, ownerId: ownerId || null, ...(item ? { enabled } : {}) } : { name: name.trim() }
      setPending(true); onPendingChange(true); setFailure('')
      try {
        const result = await request((isManager ? 'gateway/keys' : 'gateway/my/keys') + (item ? '/' + encodeURIComponent(item.id) : ''), { method: item ? 'PUT' : 'POST', body })
        const action = afterSave.current; afterSave.current = null
        if (item) { onDirtyChange(false); onSaved(); action?.() }
        else if (typeof result.token === 'string' && result.token) { onDirtyChange(false); onCreated(result.token, action) }
        else { action?.onFailure?.(); setFailure('gatewayWriteFailed') }
      } catch { afterSave.current?.onFailure?.(); afterSave.current = null; setFailure('gatewayWriteFailed') } finally { setPending(false); onPendingChange(false) }
    }
    return <form id={formId} ref={formRef} className="gateway-editor-page" onSubmit={submit}>
      <EditorToolbar formId={formId} pending={pending} canSubmit={canSubmit} dirty={signature !== initial.current} onClose={onClose} onReset={reset} t={t} />
      <div className="gateway-editor-scroll" tabIndex={0}><div className="gateway-form">
          <label><span><Pencil size={16} aria-hidden="true" />{t('gatewayName')}</span>
            <input autoFocus required maxLength={100} value={name} onChange={event => setName(event.target.value)} /></label>
          {isManager && <label><span><Shield size={16} aria-hidden="true" />{t('gatewayUser')}</span>
            <Select icon={Shield} aria-label={t('gatewayUser')} required={!item} value={ownerId} disabled={Boolean(item)} onChange={event => setOwnerId(event.target.value)}>
              <option value="">{t(item ? 'gatewayUnbound' : 'gatewaySelectUser')}</option>{(users?.length ? users.filter(user => !user.disabled || user.id === ownerId) :
                (accounts ?? []).filter(account => account.enabled || account.userId === ownerId).map(account => ({ id: account.userId, username: account.userId }))).map(user =>
                <option key={user.id} value={user.id}>{user.username ?? user.id}{user.kind === 'service' ? ' · ' + t('gatewayServiceIdentity') : ''}</option>)}
            </Select></label>}
          {isManager && <div className="gateway-field"><div className="gateway-field-heading"><label htmlFor={quotaId}><Activity size={16} aria-hidden="true" />{t('gatewayQuota')}</label>
            <FieldHelp label={t('gatewayQuota')} text={t('gatewayQuotaHint')} t={t} /></div>
            <input id={quotaId} type="number" inputMode="numeric" min="0" step="1" max={Number.MAX_SAFE_INTEGER} value={quota} onChange={event => setQuota(event.target.value)} /></div>}
          {isManager && item && <label className="gateway-check"><input type="checkbox" checked={enabled}
            onChange={event => setEnabled(event.target.checked)} />{t('gatewayEnabled')}</label>}
          {failure && <StatusMessage kind="error">{t(failure)}</StatusMessage>}
      </div></div>
    </form>
  }

  function NewKey({ token, onClose, t }) {
    return <Dialog open onOpenChange={open => { if (!open) onClose() }}>
      <DialogPanel title={t('gatewayIssued')} icon={<KeyRound size={19} aria-hidden="true" />} closeLabel={t('close')}
        description={t('gatewayIssuedDetail')} footer={<Button type="button" onClick={onClose}>{t('gatewayDone')}</Button>}>
        <div className="gateway-secret"><code>{token}</code><CopyControl value={token} label={t('gatewayCopyKey')} t={t} /></div>
      </DialogPanel>
    </Dialog>
  }

  function Keys() {
    const { t, locale } = useTranslation()
    const navigation = useWorkspaceNavigation()
    const overview = read('gateway/overview')
    const isManager = Boolean(overview.state.value?.canManage)
    const ready = Boolean(overview.state.value?.available && isManager)
    const resource = read(isManager ? 'gateway/keys' : 'gateway/my/keys', ready)
    const accounts = read('gateway/accounts', ready && isManager)
    const users = readUsers(ready && isManager)
    const [query, setQuery] = useState('')
    const [editorId, setEditorId] = useState(() => new URL(window.location.href).searchParams.get('model-key-editor'))
    const [editorDirty, setEditorDirty] = useState(false)
    const [editorPending, setEditorPending] = useState(false)
    const [editorSnapshot, setEditorSnapshot] = useState(null)
    const editorWasAuthorized = useRef(false)
    const [token, setToken] = useState(null)
    const data = resource.state.value
    const items = filtered(data?.keys ?? [], query, item => [item.name])
    const writable = overview.state.phase === 'ready' && resource.state.phase === 'ready' && ready
    if (data) editorWasAuthorized.current = true
    const selected = editorId && editorId !== 'new' ? data?.keys?.find(item => item.id === editorId) ?? (editorSnapshot?.id === editorId ? editorSnapshot : null) : null
    const saveRef = useRef(null)
    const afterToken = useRef(null)
    const guard = useFormGuard(Boolean(editorId), editorDirty, editorPending, saveRef, navigation, t)
    useFocusAfterEditor(Boolean(editorId || token), false, '.gateway-add-key', editorSnapshot?.id)
    const hasHostBreadcrumbs = useWorkspaceBreadcrumbs(editorId ?
      editorId === 'new' ? [{ label: t('gatewayCreateKey') }] :
        [{ label: selected?.name ?? t('gatewayKeys') }, { label: t('gatewayEditKey') }] : [],
    { back: editorId ? { label: t('gatewayBackKeys'), href: keyUrl(null), onActivate: leaveEditor } : undefined })
    useEffect(() => {
      const sync = () => setEditorId(new URL(window.location.href).searchParams.get('model-key-editor'))
      window.addEventListener('popstate', sync)
      return () => window.removeEventListener('popstate', sync)
    }, [])
    useEffect(() => { if (navigation) setEditorId(new URLSearchParams(navigation.search).get('model-key-editor')) }, [navigation?.search])
    useEffect(() => { if (editorId && editorId !== 'new' && selected && editorSnapshot?.id !== selected.id) setEditorSnapshot(selected) },
      [editorId, selected?.id, editorSnapshot?.id])
    function keyUrl(id) {
      const url = new URL(window.location.href)
      if (id) url.searchParams.set('model-key-editor', id); else url.searchParams.delete('model-key-editor')
      return url.pathname + url.search + url.hash
    }
    function openEditor(item) {
      const id = item?.id ?? 'new'
      pushLocation(navigation, keyUrl(id))
      setEditorId(id); setEditorSnapshot(item ?? null); setEditorDirty(false)
    }
    function leaveEditor() {
      guard.ask(() => { pushLocation(navigation, keyUrl(null)); setEditorId(null); setEditorDirty(false) })
    }
    function changed() {
      pushLocation(navigation, keyUrl(null)); setEditorId(null); setEditorDirty(false)
      resource.refresh(); overview.refresh()
    }
    async function remove(item) { await request((isManager ? 'gateway/keys/' : 'gateway/my/keys/') + encodeURIComponent(item.id), { method: 'DELETE' }); resource.refresh(); overview.refresh() }
    if (overview.state.value?.available && !isManager) return <div className="gateway-page gateway-resource-page">
      <Empty icon={KeyRound} title={t('gatewayPersonalKeys')} detail="">
        <Button asChild variant="ghost"><a href="/app/plugins/identity/me?tab=credentials" onClick={event => {
          if (!navigation?.navigate || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
          event.preventDefault(); navigation.navigate('/app/plugins/identity/me?tab=credentials')
        }}>{t('gatewayOpenPersonal')}</a></Button>
      </Empty>
    </div>
    if (editorId) return <div className="gateway-page gateway-resource-page">
      {!hasHostBreadcrumbs && <PageToolbar className="gateway-toolbar"><Button asChild type="button" size="icon" variant="ghost">
        <a href={keyUrl(null)} onClick={event => { event.preventDefault(); leaveEditor() }} aria-label={t('gatewayBackKeys')}><ArrowLeft size={19} aria-hidden="true" /></a>
      </Button></PageToolbar>}
      <SectionStatus overview={overview} resource={resource} t={t} allowUser />
      {(editorId === 'new' && editorWasAuthorized.current || editorId !== 'new' && selected) &&
        <KeyEditor key={editorId} item={editorId === 'new' ? null : selected} isManager={isManager}
          accounts={accounts.state.value?.accounts} users={users.state.value} onClose={leaveEditor} onSaved={changed} saveRef={saveRef}
          onCreated={(value, after) => { changed(); afterToken.current = after; setToken(value) }} onDirtyChange={setEditorDirty} onPendingChange={setEditorPending}
          canSubmit={Boolean(writable)} t={t} />}
      {guard.dialog}
    </div>
    return <div className="gateway-page gateway-resource-page">
      <PageToolbar className="gateway-toolbar"><SearchBox label={t('gatewaySearchKeys')} value={query} onChange={setQuery} />
        {writable && <Button type="button" size="icon" className="gateway-add-key" onClick={() => openEditor(null)} aria-label={t('gatewayCreateKey')} title={t('gatewayCreateKey')}>
          <Plus size={19} aria-hidden="true" /></Button>}</PageToolbar>
      <SectionStatus overview={overview} resource={resource} t={t} allowUser />
      {data && <>
        {!items.length ? <Empty icon={KeyRound} title={t(query ? 'gatewayNoMatches' : 'gatewayNoKeys')}
          detail={query ? '' : t('gatewayNoKeysDetail')}>{writable && !query &&
            <Button type="button" onClick={() => openEditor(null)}><Plus size={17} aria-hidden="true" />{t('gatewayCreateKey')}</Button>}</Empty> :
          <ul className="gateway-cards gateway-key-cards" tabIndex={0}>{items.map(item => <GatewayRow card key={item.id} item={item} type="key" t={t}
            onEdit={writable && isManager ? openEditor : undefined} onDelete={writable ? remove : undefined}>
            <div className="gateway-compact-content"><div className="gateway-upstream-header"><span className="gateway-item-icon"><KeyRound size={19} aria-hidden="true" /></span>
              <div className="gateway-upstream-title"><strong title={item.name}>{item.name}</strong>
                <span className="gateway-badge" data-enabled={item.enabled}>{t(item.enabled ? 'gatewayEnabledState' : 'gatewayDisabledState')}</span></div></div>
              <div className="gateway-upstream-content"><p>{t('gatewayQuotaSummary', { used: number(item.usedTokens, locale),
                quota: item.quotaTokens == null ? t('gatewayUnlimited') : number(item.quotaTokens, locale) })}</p>
              <div className="gateway-item-meta"><span>{t('gatewayCreated')}: {date(item.createdAt, locale)}</span>
                {item.reservedTokens > 0 && <><span>·</span><span>{t('gatewayReserved')}: {number(item.reservedTokens, locale)}</span></>}</div>
            </div></div>
          </GatewayRow>)}</ul>}
      </>}
      {token && <NewKey token={token} onClose={() => { setToken(null); const action = afterToken.current; afterToken.current = null; action?.() }} t={t} />}
    </div>
  }

  function Reconcile({ record, onClose, onSaved, t }) {
    const formId = useId()
    const [promptTokens, setPrompt] = useState('')
    const [completionTokens, setCompletion] = useState('')
    const [totalTokens, setTotal] = useState('')
    const [pending, setPending] = useState(false)
    const [failure, setFailure] = useState('')
    async function submit(event) {
      event.preventDefault()
      if (pending) return
      const values = [promptTokens, completionTokens, totalTokens]
      const amounts = values.map(Number)
      if (values.some(value => value === '') || amounts.some(value => !Number.isSafeInteger(value) || value < 0) || amounts[2] < amounts[0] + amounts[1]) {
        setFailure('gatewayInvalidUsage'); return
      }
      setPending(true); setFailure('')
      try {
        await request('gateway/usage/' + encodeURIComponent(record.id) + '/reconcile', { method: 'POST',
          body: { promptTokens: amounts[0], completionTokens: amounts[1], totalTokens: amounts[2] } })
        onSaved()
      } catch { setFailure('gatewayWriteFailed') } finally { setPending(false) }
    }
    return <Dialog open onOpenChange={open => { if (!open && !pending) onClose() }}>
      <DialogPanel side="right" mobile="fullscreen" title={t('gatewayReconcile')} closeLabel={t('close')}
        closeDisabled={pending} icon={<Activity size={19} aria-hidden="true" />} description={t('gatewayReconcileDetail')}
        footer={<Button type="submit" form={formId} disabled={pending}>{pending ? t('gatewaySaving') : t('gatewaySave')}</Button>}>
        <form id={formId} className="gateway-form" onSubmit={submit}>
          {[[t('gatewayInput'), promptTokens, setPrompt], [t('gatewayOutput'), completionTokens, setCompletion], [t('gatewayTotal'), totalTokens, setTotal]]
            .map(([label, value, setValue]) => <label key={label}><span><Activity size={16} aria-hidden="true" />{label}</span>
              <input type="number" inputMode="numeric" min="0" step="1" max={Number.MAX_SAFE_INTEGER} required value={value}
                onChange={event => setValue(event.target.value)} /></label>)}
          {failure && <StatusMessage kind="error">{t(failure)}</StatusMessage>}
        </form>
      </DialogPanel>
    </Dialog>
  }

  function Usage() {
    const { t, locale } = useTranslation()
    const navigation = useWorkspaceNavigation()
    const overview = read('gateway/overview')
    const isManager = Boolean(overview.state.value?.canManage)
    const ready = Boolean(overview.state.value?.available && (isManager || overview.state.value?.account?.enabled))
    const initialParams = () => new URLSearchParams(window.location.search)
    const [query, setQuery] = useState(() => initialParams().get('usage-q') ?? '')
    const [model, setModel] = useState(() => initialParams().get('usage-model') ?? '')
    const [start, setStart] = useState(() => initialParams().get('usage-start') ?? '')
    const [end, setEnd] = useState(() => initialParams().get('usage-end') ?? '')
    const [order, setOrder] = useState(() => initialParams().get('usage-order') === 'asc' ? 'asc' : 'desc')
    const [paging, setPaging] = useState({ key: '', cursors: [null] })
    const [reconciling, setReconciling] = useState(null)
    const [now, setNow] = useState(() => Date.now())
    const range = usageDateRange(start, end)
    const filterKey = JSON.stringify([query, model, start, end, order])
    const cursors = paging.key === filterKey ? paging.cursors : [null]
    const params = new URLSearchParams({ limit: '50', order })
    if (query.trim()) params.set('q', query.trim())
    if (model.trim()) params.set('model', model.trim())
    if (range.from) params.set('from', range.from)
    if (range.until) params.set('until', range.until)
    if (cursors.at(-1)) params.set('cursor', cursors.at(-1))
    const resource = read((isManager ? 'gateway/usage?' : 'gateway/my/usage?') + params, ready && range.valid)
    const keys = read(isManager ? 'gateway/keys' : 'gateway/my/keys', ready)
    function syncFilters() {
      const values = new URLSearchParams(window.location.search)
      setQuery((values.get('usage-q') ?? '').slice(0, 256))
      setModel((values.get('usage-model') ?? '').slice(0, 512))
      setStart(values.get('usage-start') ?? '')
      setEnd(values.get('usage-end') ?? '')
      setOrder(values.get('usage-order') === 'asc' ? 'asc' : 'desc')
    }
    useEffect(() => {
      window.addEventListener('popstate', syncFilters)
      return () => window.removeEventListener('popstate', syncFilters)
    }, [])
    useEffect(() => { if (navigation) syncFilters() }, [navigation?.search])
    function setFilter(name, value, apply) {
      apply(value)
      const url = new URL(window.location.href)
      if (value && !(name === 'usage-order' && value === 'desc')) url.searchParams.set(name, value)
      else url.searchParams.delete(name)
      if (navigation?.replace) navigation.replace(url.pathname + url.search + url.hash)
      else window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash)
    }
    useEffect(() => {
      const timer = setInterval(() => setNow(Date.now()), 30_000)
      return () => clearInterval(timer)
    }, [])
    const keyNames = new Map((keys.state.value?.keys ?? []).map(key => [key.id, key.name]))
    const data = resource.state.value
    const items = data?.records ?? []
    const hasFilters = Boolean(query.trim() || model.trim() || start || end)
    const columns = [
      { id: 'time', header: t('gatewayTime'), render: item => date(item.createdAt, locale) },
      { id: 'key', header: t('gatewayKey'), render: item => keyNames.get(item.keyId) ?? item.keyId ?? '—' },
      { id: 'provider', header: t('gatewayUsageProvider'), render: item => item.sourceName ?? t('gatewayUnknown') },
      { id: 'model', header: t('gatewayModel'), render: item => item.model },
      { id: 'status', header: t('gatewayResult'), render: item => <span className="gateway-badge" data-status={item.status}>{
        t(({ completed: 'gatewayRequestSuccess', failed: 'gatewayRequestFailed', unknown: 'gatewayRequestUncertain',
          pending: 'gatewayRequestPending', reconciled: 'gatewayRequestReconciled' })[item.status] ?? 'gatewayUnknown')}</span> },
      { id: 'input', header: t('gatewayInput'), render: item => number(['completed', 'reconciled'].includes(item.status) ? item.promptTokens : null, locale) },
      { id: 'output', header: t('gatewayOutput'), render: item => number(['completed', 'reconciled'].includes(item.status) ? item.completionTokens : null, locale) },
      { id: 'usage', header: t('modelLogsUsage'), render: item => usageParts(item, t, locale).join(' · ') || '—' },
      { id: 'actions', header: '', render: item => isManager && (item.status === 'unknown' || item.status === 'pending' &&
        Number.isFinite(Date.parse(item.createdAt)) && now - Date.parse(item.createdAt) >= 11 * 60_000) && overview.state.phase === 'ready' &&
        resource.state.phase === 'ready' && <Button type="button" size="icon" variant="ghost" onClick={() => setReconciling(item)}
          title={t('gatewayReconcile')} aria-label={t('gatewayReconcile') + ' · ' + item.model}><Activity size={17} aria-hidden="true" /></Button> },
    ]
    return <div className="gateway-page gateway-resource-page">
      <PageToolbar align="end" className="gateway-toolbar">
        <ToolbarButton label={t(order === 'asc' ? 'gatewayUsageAscending' : 'gatewayUsageDescending')}
          icon={order === 'asc' ? icons.ArrowUp : icons.ArrowDown}
          onClick={() => setFilter('usage-order', order === 'asc' ? 'desc' : 'asc', setOrder)} />
        <Popover><PopoverTrigger asChild><ToolbarButton label={t('gatewayUsageFilters')} icon={icons.Filter}
          data-filter-active={Boolean(model || start || end) || undefined} /></PopoverTrigger>
          <PopoverContent align="end" className="gateway-usage-filters" aria-label={t('gatewayUsageFilters')}>
            <label><span><Clock size={16} aria-hidden="true" />{t('gatewayUsageStart')}</span>
              <input type="date" value={start} max={end || undefined} onChange={event => setFilter('usage-start', event.target.value, setStart)} /></label>
            <label><span><Clock size={16} aria-hidden="true" />{t('gatewayUsageEnd')}</span>
              <input type="date" value={end} min={start || undefined} onChange={event => setFilter('usage-end', event.target.value, setEnd)} /></label>
            <label><span><Layers size={16} aria-hidden="true" />{t('gatewayModel')}</span>
              <input type="search" maxLength={512} value={model} placeholder={t('gatewayUsageModel')}
                onChange={event => setFilter('usage-model', event.target.value, setModel)} /></label>
          </PopoverContent></Popover>
        <SearchBox label={t('gatewayUsage')} value={query} queryParam="usage-q" onChange={value => {
          const next = value.slice(0, 256)
          if (ui.ToolbarSearch) setQuery(next); else setFilter('usage-q', next, setQuery)
        }} />
      </PageToolbar>
      <SectionStatus overview={overview} resource={range.valid ? resource : { state: { phase: 'ready' } }} t={t} allowUser />
      {!range.valid && <StatusMessage kind="error">{t(range.reason === 'order' ? 'gatewayUsageInvalidRange' : 'gatewayUsageInvalidDate')}</StatusMessage>}
      {range.valid && data && <>
        {items.length ? <div className="gateway-table gateway-usage-table" tabIndex={0} aria-label={t('gatewayUsage')}>
          <ResourceTable rows={items} columns={columns} rowKey={item => item.id} emptyLabel={t('gatewayNoMatches')} /></div> :
          <Empty icon={Activity} title={t(hasFilters || data.hasRecords ? 'gatewayNoMatches' : 'gatewayNoUsage')}
            detail={hasFilters || data.hasRecords ? '' : t('gatewayNoUsageDetail')} />}
        {(cursors.length > 1 || data.hasMore) && <div className="gateway-logs-pagination">
          <Button type="button" variant="ghost" disabled={cursors.length <= 1 || resource.state.phase !== 'ready'}
            onClick={() => setPaging({ key: filterKey, cursors: cursors.slice(0, -1) })}>{t('gatewayPrevious')}</Button>
          <span aria-live="polite">{cursors.length}{Number.isSafeInteger(data.total) ? ' / ' + Math.max(1, Math.ceil(data.total / 50)) : ''}</span>
          <Button type="button" variant="ghost" disabled={!data.hasMore || !data.nextCursor || resource.state.phase !== 'ready'}
            onClick={() => setPaging({ key: filterKey, cursors: [...cursors, data.nextCursor] })}>{t('gatewayNext')}</Button>
        </div>}
      </>}
      {reconciling && <Reconcile record={reconciling} onClose={() => setReconciling(null)}
        onSaved={() => { setReconciling(null); resource.refresh(); overview.refresh(); keys.refresh() }} t={t} />}
    </div>
  }

  const ProxyManagement = createProxyManagementPage({ React, ui, icons, useTranslation, useRevalidatedResource, request,
    read, GatewayRow, Empty, SubscriptionDialog, SearchBox })
  return { Overview, Upstreams, Scopes, Accounts, GroupQuotas, Keys, Usage, ProxyManagement }
}
