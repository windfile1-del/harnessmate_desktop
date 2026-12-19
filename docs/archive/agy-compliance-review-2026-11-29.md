# AGY 接入合规审查（2026-11-29）

## 审查身份与结论

- 被审查源码：`D:/HarnessMate/b6-w3-kernel`，分支 `codex/b6-w3-kernel`。
- 固定提交：`b4f6904d438b9ecd7f9e4806c03969577ec763cd`；读取时工作树干净。
- 原审查仅在规划目录新增文档，没有修改 B6 源码、账号设置或现有未提交文件。本修复分支保留该审查快照；下文行号和结论对应上述固定基准，修复结果另见 [最小修复记录](agy-compliance-minimal-fix-2026-11-29.md)。
- 方法：静态调用链审查，以及 Google 官方文档、官方仓库维护者回复和 T3 Code 上游记录核对。没有运行登录、额度查询、真实模型请求或付费实验，没有读取用户 token 内容。
- 结论：保留官方 ACP 的单用户交互接入方向有公开依据；现有主动额度查询、多账号使用说明和来源认证不能据此一起宣称合规。建议先修正这些路径，再发布 AGY 消费者账号支持声明。

## 一、政策与传闻核实

### 1. 第三方接入不是一概禁止，也不是获得任意调用授权

[附加条款第 6 条](https://antigravity.google/terms) 对第三方访问作出广泛限制，并写明可能暂停或终止 Antigravity / Gemini CLI 账号。[FAQ](https://antigravity.google/docs/faq) 进一步说明：消费者计划不支持把 `agy -p` 包装进第三方 coding agent / application，以及自动轮换账号。

但 [Other editors (ACP)](https://antigravity.google/docs/ide/extensions/acp/) 明确允许任意 ACP 客户端启动官方 `agy acp`。因此，不能只摘录条款就说所有第三方 UI 都违规，也不能只看到 ACP 就说任何后台任务都获准。

官方 CLI 仓库 [#1411 的 Collaborator 回复](https://github.com/google-antigravity/antigravity-cli/issues/1411) 区分：单用户交互式 ACP 编辑器受支持；外部 agent / 队列封装、OAuth 抽取或代理、多账号池不受支持。该回复同时表示不存在私人条款豁免。T3 Code 被列举为交互式 ACP 客户端，不等于额度接口、模型或自动化权限的整体白名单。

### 2. T3 Code 额度探测风险：已获得维护者直接证据

[T3 Code #43026](https://github.com/pingdotgg/t3code/pull/43026) 删除了私有额度探测及相关凭据处理。[#43955 中的 Member 回复](https://github.com/pingdotgg/t3code/issues/43955) 明确表示 Google 告知其：调用内部 `cloudcode-pa.googleapis.com` API 可能触发账号标记；因而从本地和 hub 两条路径移除。其称 ACP 尚不返回额度，已请求 Google 增加支持。

同一 issue 有用户报告 `VALIDATION_REQUIRED` / 403。这能佐证账号风控事件，不能独立证明每例永久封号的根因。没有获得 Google 逐案封禁记录，也没有把“进入白名单”核实成不限功能的豁免。

### 3. 自定义 agent 高费率：属实；精确四倍要标明证据范围

[官方 CLI #1890](https://github.com/google-antigravity/antigravity-cli/issues/1890) 的报告对比 1.5.16 / 1.5.17：`agy acp --agent <custom-agent>` 对指定 Gemini 模型的每 token 额度消耗约四倍，默认 agent 对照不变。

11 月 27 日 Collaborator 回复确认这是有意行为：自定义 agent（包括 `.agents/agents/*`、插件 agent 及其子代理）采用较高费率，默认及内置 agent 未变，并建议普通指令使用 rules / skills。维护者确认的是较高费率；精确四倍来自该 issue 实测，不能未经依据扩展到全部模型、版本和身份。关闭为 completed 不代表恢复旧费率。

另一个不同问题是新进程/新会话的冷缓存：[官方 #1411](https://github.com/google-antigravity/antigravity-cli/issues/1411) 维护者说明普通交互、`-p` 和 ACP 共用额度桶及每 token 权重，冷缓存可使每轮更贵。不要用这个解释取代 #1890 自定义 agent 的独立费率变化。

### 4. 其他必须遵守的边界

- [Google 论坛 11 月 16 日答复](https://discuss.ai.google.dev/t/tos-clarification-parallel-antigravity-acp-sessions-across-multiple-paid-ai-pro-accounts-in-t3-code/200536/2)：单账号内并行与原生 subagent / swarm / teamwork 有支持依据；同一主机并发多个消费者账号、跨账号委派有账号池风险，高并发/外部 MCP 委派应改用相应 API 产品。这是官方论坛答复，应与正式条款区分。
- [ACP 文档](https://antigravity.google/docs/ide/extensions/acp/)：Gemini 面向所有客户端；第三方模型只向列出的 IDE 客户端提供。账号套餐包含 Claude / GPT，不等于任意 ACP 客户端可用。
- `oauth-business`、API key、Agent Platform 分属不同产品与合同范围；枚举值或企业邮箱本身不构成任意自动化许可。需要按实际认证产品及管理员条款判断。
- [2026 年 2 月官方封禁公告](https://github.com/google-gemini/gemini-cli/discussions/20632) 曾说明 Antigravity 风控会连带 Gemini CLI / Code Assist。它是历史公告，不证明 11 月每个 T3 事件的原因，也不表示整个 Google 账号必然被删除。

## 二、B6 源码发现

下列路径及行号均相对于被审查的 B6 工作树，不是本文所在旧 main 的源码。

### AGY-C01：额度查询仍主动联网，且打开看板就触发（优先修正）

确认调用链：

1. `plugins/bundled/core.account-usage/ui/panel.js:155` 的初始化调用 `loadAccounts()`；`39` 另有强制刷新按钮。
2. `packages/daemon/src/plugin-host/builtin/harness-pages.ts:15` 的 `/accounts` 调用 `collectAccountUsage`。
3. `packages/daemon/src/core/usage-service.ts:117` 遍历全部注册 adapter，`125` 使用 `Promise.all`，`282` 调 `readUsageLimits()`。
4. `packages/daemon/src/harnesses/agy/agy-driver.ts:559` 调 `probeAgyUsageViaCli`。
5. `packages/daemon/src/harnesses/agy/agy-usage.ts:181` 调 `inspectAgyCommand('/usage')`。
6. `packages/daemon/src/harnesses/agy-commands.ts:92` 构建 `-p /usage --output-format json --print-timeout 20s`，超时由外层 25 秒收口。

这是经官方 CLI 的主动查询，不是 T3 已删除的直接私有 HTTP 请求，也不是本地历史统计。[官方 /usage 文档](https://antigravity.google/docs/cli/commands/usage/) 明确说该命令会从后端刷新额度。

没有找到 Google 对第三方平台自动执行这条查询的明确许可，也没有证据证明这条 CLI 查询本身已导致 HarnessMate 封号。判定是授权边界未确认，应暂停自动使用，不能将“官方 CLI”“只读”“不改会话”当作合规证明。

60 秒是 `UsageService` 缓存 TTL，并非每分钟后台定时器；本次没有把它误报成固定轮询。过期后再次请求、强制刷新及不同调用入口仍可启动 CLI。

还必须覆盖：`core/harness-commands.ts:101` 的聊天 `/usage`、原生命令 `composition.ts:367` 的 `queryUsage`，及 `native/ecosystem/service.ts:717` 的 opt-in 查询路径。只改看板会漏掉其他入口。

### AGY-C02：公开原生命令服务会把来源缺失当作用户操作（确认的实现缺口）

- `plugins/harness-agy-default/index.ts:687` 依客户端 DTO 的 `verifiedByHost` 布尔值铸造内部 proof。
- 同文件 `980` 的 `submitCommand` 在未传 provenance 时，`994` 自动填入 `human_direct` / `verifiedByHost: true`。
- `harnesses/agy/native/commands/router.ts:386` 在没有显式来源时也默认铸造 `human_direct`。
- `submitCommand` 在 `index.ts:1111` 调用 router 时未传递已验证的来源。
- 公开契约含 `agy.runtime.v1`；`plugin-host/isolation/rpc-router.ts:671` 的普通 `service.call` 可解析并调用服务，`plugin-host/service-access.ts:4` 没有把这些 AGY 方法纳入内部操作列表。

因此，缺少用户操作凭据的插件服务调用，可以在满足 binding / catalog / feature gate 等业务条件后通过这层来源判断。不是说所有命令均可执行：现有能力门控、代次、幂等和工作流限制依然有效。本次没有用真实账号运行绕过实验。

`permissive` 另能关闭该插件服务的来源检查（`index.ts:678`）。但 `SessionManager` 仍有独立 `assertAgyConsumerProvenance`，不能声称一个配置就关闭了全系统全部检查。

修正方向：在 AGY provider 内根据真实调用上下文判定来源；缺失来源不能自动补成用户；跨插件布尔字段不能充当用户操作证明。保留普通插件扩展能力，API 产品仍按其实际条款支持自动化。

### AGY-C03：多账号 UI 的“手动即可”承诺过宽（优先修正文案与行为）

- `core.account-usage/ui/panel.js:85` 提示多 AGY 账号仅支持手动切换，并直接提供切换按钮。
- `core/failover-service.ts:313` 起对 AGY 自动切换设有阻断/降级，方向正确。
- 但 `native/wiring/provenance.ts:110` 将 `manual_user_switch` 作为允许来源；该分类没有区分因额度耗尽而换账号与正常身份切换。

自动切换被挡住，不等于手动汇聚多个消费者订阅的额度就获准。官方论坛还单独提示多账号同时运行的风险。当前多 profile 数据隔离不是额度池使用授权。

建议允许保存身份，但不要宣称手动额度接力天然合规；个人订阅默认使用一个选定身份，不设计额度耗尽后的跨账号续跑。企业/API 产品按实际授权另行适配，不删除已有会话或凭据。

### AGY-C04：SSH 环境兼容技巧与版本策略需要重新评估（待确认边界）

`agy-launch-context.ts:11,134` 在个人账号隔离模式、没有真实 SSH 环境时注入 `SSH_CONNECTION=127.0.0.1 0 127.0.0.1 0`。旧开发文档说明目的是触发文件凭据存储，避免共享 keyring 串号。

这是模拟环境信号，不是冒充 Zed，也没有证据证明它已触发封禁；但官方登录支持 SSH，并不自动证明为多账号隔离合成 SSH 信号受支持。建议优先改用上游明确支持的登录/存储机制；在获得确认前将该兼容路径列为未确认，避免进一步依赖。

同文件 `120` 对子进程禁用 CLI 自动更新。为了可复现不自动更新不等于违规，但应显示真实版本、提供升级入口和失效兼容提示，不能把旧版曾通过验证当作当前政策保证。

### AGY-C05：自定义 agent 成本说明缺失；默认四倍未被坐实

- `agy-driver.ts:385` 默认启动参数为 `['acp', '--stdio']`；审查到的启动构建没有自动添加 `--agent`。
- `native/ecosystem/discovery.ts:244` 的 `launchFlag: '--agent'` 是发现结果元数据，不等于执行。
- `native/ecosystem/service.ts:549` 只读展示 custom agents，提示切换可能需要新会话或 fork。
- 已审查的 AGY 模块没有与 #1890 对应的高费率提示。

因此，不能说 HarnessMate 默认普通聊天必定四倍。真正需覆盖的是用户选择/原生调用自定义 agent、插件提供的 AGY agent 及其子代理的路径；默认 agent 也可能调用自定义 subagent。费用提示应说明较高费率及证据对应版本，不用自动探测额度来验证。

HarnessMate 功能插件与 Google 的 custom agent 是不同概念，安装一个本地 UI 插件本身不等于开启 Google 自定义 agent 计费。

### AGY-C06：模型与企业能力应跟随实际 ACP 回执（边界项）

`agy-driver.ts:61` 仍可用顶层 `agy models` 列出账号模型；`classifyModelGroup` 识别 Claude / GPT，但这不能证明这些模型对 HarnessMate ACP 获授权。

正面结果：`strict-acp-adapter.ts:1036` 对外声明 `harnessmate-desktop`，不是伪装 Zed / JetBrains；`584` 的探测也使用 `harnessmate-probe`。模型切换失败会记录真实回执（`1327` 起），没有在已审查代码中发现伪装客户端来解锁第三方模型。

建议可选模型以当前真实客户端的 ACP 回执为准，不因顶层 CLI 或 IDE 历史模型可见就宣称可用；被拒绝时明确显示原因，不绕路请求。

## 三、没有在已审查路径中发现的行为

- 未发现应用直接调用 `retrieveUserQuotaSummary` / `fetchAvailableModels` 等私有额度 HTTP API；这些字符串命中主要在历史研究文档。
- 未发现本接入代码抽取/刷新 Google OAuth token 后转发到自建模型代理。
- 登录主要启动官方 `agy acp --login`，将用户回填授权码写入该子进程 stdin（`agy-auth-service.ts:206,375`）；本次未读取 token 内容。
- 个人订阅的外部自动委派/自动 failover 在多处已有阻断，不能说当前完全没有约束。
- 本地历史导入、已有 token 用量聚合、ACP 被动 usage 事件解析，与主动查剩余额度不同，不能一起误删。

以上均是限定源码范围的静态结论，不是二进制来源认证、运行抓包结果或全插件生态保证；用户指定的任意可执行文件、第三方插件行为与部署版本另计。

## 四、建议实施顺序与验收范围

1. **先处理主动额度查询与误导性声明**：AGY 看板只展示已有本地统计/实际 ACP 被动数据；其余主动 `/usage` 入口统一处理为说明并引导用户在官方产品查看。Google 以后明确提供支持接口后再接入。不要改成另一条私有接口或合成唤醒。
2. **修正 AGY 来源传递**：去掉默认 human 与客户端布尔自证，保留真实来源贯穿 router；确认外部自动委派在个人订阅下不能通过公开服务“洗成”手动操作。范围在 AGY 接入，不增加内核全局业务权限墙。
3. **修正账号和计费体验**：不把手动切换描述为规避额度限制的合规方法；明确自定义 agent 高费率、实际 CLI 版本及真实模型可用性。SSH 隔离兼容路径需上游依据，API/企业接入按产品授权明确配置。

必要离线验收：看板加载/刷新、聊天 `/usage`、ecosystem query、原生命令等路径均不得偷偷启动额度子进程；插件自动调用不因缺失来源而变为 human；单账号正常 ACP 聊天、原生能力、历史与本地统计保留；默认参数不隐式增加 `--agent`；额度受限/账号风控时不自动换消费者账号或重试唤醒。

不为合规验收反复查询真实额度、不做可能触发风控的 A/B 封禁实验。需要 Google 澄清的具体问题是：第三方交互式 ACP 客户端可否代执行 `-p /usage`、支持的凭据隔离方式，以及自定义 agent 各模型/版本费率范围。尚未联系 Google，不把本审查意见当成 Google 授权。
