# HarnessMate CLI

首版支持独立终端和 V10 桌面会话，使用同一套模型循环和文件工具。需要 Node.js 22.13 或更新版本，以及支持 Chat Completions 工具调用的模型端点。

## 从仓库根目录运行

下面的端口和模型名是示例，请换成实际配置。模型服务需要另外运行。

```powershell
$env:HM_BASE_URL = 'http://127.0.0.1:11434/v1'
$env:HM_MODEL = 'your-tool-capable-model'
node packages/hm-cli/src/cli.mjs doctor
node packages/hm-cli/src/cli.mjs run "查看项目目录和 README，概述启动步骤"
node packages/hm-cli/src/cli.mjs run "修改指定文件并执行测试" --mode manual --max-steps 12
$env:HM_STATE_DIR = 'D:\HarnessMate\state\hm-cli'
node packages/hm-cli/src/cli.mjs run "开始任务并保存检查点"
node packages/hm-cli/src/cli.mjs run "继续刚才的任务" --resume <会话-UUID>
node packages/hm-cli/src/cli.mjs tui --mode plan --max-steps 12
```

## 交互式 TUI（`hm tui`）

`hm tui` 提供零外部依赖的终端交互式会话（支持 Windows PowerShell 与常规 UTF-8 终端；非 TTY 或设置 `NO_COLOR` 时自动关闭 ANSI 颜色）。

```powershell
node packages/hm-cli/src/cli.mjs tui [--mode plan|manual] [--model ID] [--max-steps 12] [--resume UUID] [--base-url URL] [--cwd DIR]
```

- **凭据规则**：与 `hm run` 一致，仅从环境变量 `HM_API_KEY` 读取并立即从进程环境清除，不提供 `--api-key` 参数，绝不在界面或 `/status` 中回显密钥。
- **斜杠命令**：
  - `/help` — 查看命令列表与快捷键说明
  - `/status` — 查看会话 ID、模型、模式、最大步数、目录、端点、已完成轮次、累计用量与凭据配置状态
  - `/mode <plan|manual>` — 切换权限模式并保留当前会话上下文
  - `/models` — 查询 `{baseUrl}/models` 可用模型（禁止重定向、3 秒超时、512 KiB / 200 模型上限，不支持时回退显示当前配置模型）
  - `/model <id>` — 切换模型（因检查点/会话实例与模型绑定，将提示并保留原会话 ID 后新建会话）
  - `/max-steps <1..40>` — 调整单轮最大步数
  - `/new` — 关闭当前会话并开启新会话
  - `/resume <uuid>` — 恢复指定 UUID 的持久化会话（需配置 `HM_STATE_DIR`，失败时保持当前会话不变）
  - `/clear` — 清空终端屏幕（仅 TTY）
  - `/exit` / `/quit` — 关闭会话并退出
- **多行输入与审批**：行尾加 `\` 可继续输入下一行。`manual` 模式下触发写入/命令审批时，会内联展示工具摘要、脱敏参数与高亮 diff，输入 `y` / `yes` 允许一次，输入 `n` 或直接回车拒绝（非交互管道模式自动拒绝）。
- **`Ctrl+C` 行为**：轮次执行或等待审批时按 `Ctrl+C` 仅取消当前轮次并返回 `hm> ` 提示符，不退出 TUI；空闲时按一次 `Ctrl+C` 提示，2 秒内连按第二次 `Ctrl+C` 干净关闭会话并退出。

如需凭据，在启动进程前用自己的凭据管理方式注入环境变量 `HM_API_KEY`。请勿将密钥写入地址或项目文件。端点仅接受 HTTPS 或回环 HTTP，基础地址应包含服务要求的路径前缀。模型会接收用户输入、所选文件内容和工具结果。使用前请确认目的端点有权处理这些资料。

- `doctor` 只检查本地配置，不连接模型服务。单次调用从当前目录开始。
- `plan` 为默认值，只提供列目录和文件读取。`manual` 增加文件编辑与命令执行，每次操作前显示审批信息。非交互终端和 `--json` 会拒绝需要审批的操作。
- `--max-steps` 控制单轮模型请求数，默认 12，允许 1 到 40。用尽预算时停止，最后一次请求返回的新工具调用不会执行。
- `--json` 每行输出一个事件（首行包含 `native_session_ready` 及会话 ID）；普通模式在 stderr 告知新建或已恢复的会话 ID。退出码 0 表示本轮正常结束，1 表示错误，130 表示取消。请同时核对工具状态，尤其是命令退出码。
- `run_command` 仅在获批执行时于进程启动前和结束后各采集一次工作区快照，并在 `AgentSession` / CLI `--json` / `worker --stdio` 的 `tool.call.completed` 事件上附加可选 `commandEvidence`（未获批或被拒绝时不执行也不采集、不伪造该字段）。`commandEvidence` 仅包含结构化摘要，绝不写入模型消息或会话检查点。
- `HM_STATE_DIR`（以及 `AgentSession` / worker `initialize` 中的可选 `stateDir`）必须为独立于工作目录的绝对路径；未设置时保持无状态。传入 `--resume <UUID>` 或 `nativeSessionId` 会校验检查点存在且与真实工作目录、`baseUrl` 和 `model` 一致，否则报错。
- 检查点按会话 ID 原子保存，并通过会话锁防并发写入。历史仅保留有限的最近 10 组成功 `user`/`assistant` 脱敏文本（单条不超过 4000 字符、总计不超过 24000 字符），轮次去重仅保留最近 200 个已使用 `turnId`（超出窗口的旧历史与更早轮次 ID 会被裁剪），同时保存累计 `usage` 以及 `edit_file`/`run_command` 的写前未完成副作用标记，不保存配置密钥、审批记录或工具原始 I/O。`run_command` 的未完成标记仅记录安全命令名摘要（不保存 shell 参数、环境变量或令牌），系统提示词也不会拼入未确认命令/路径或轮次原文。若上一轮存在未确认副作用，恢复时会明确告警结果未知并要求核对，下一轮在代码层强制降级为只读核查（即使传入 `manual` 模式也仅提供 `list_files`/`read_file`，直接拒绝写入或执行命令且不触发审批，绝不自动重放）；核查轮成功后再恢复原策略，核查失败则保留标记并继续告警。

## 接入桌面

在完整桌面仓库按原有流程运行 `pnpm build`，使用新构建的 daemon、插件和 V10。构建脚本将独立 worker 放在 `plugins/bundled/core.harness.hm/runtime/hm-worker.mjs`。已有运行中的桌面进程不会自动加载源码改动。

在 V10 的引擎中心选择 **HarnessMate CLI**，可填写端点和模型 ID，也可在启动桌面服务前设置上面的环境变量。只有端点与服务启动时的 `HM_BASE_URL` 匹配，驱动才传递 `HM_API_KEY`。探测就绪仅表示配置、状态目录和 worker 可用。新建会话时选择相应权限模式。

桌面端通过当前绑定的审批策略处理编辑和命令，支持计划、手动、自动接受编辑和自动审批。自动模式仍遵守拒绝规则与高风险审查。文件工具会核对工作区边界及审批前后的文件内容。命令由系统 shell 执行，能访问当前系统用户的资源，工作目录并不构成操作系统沙箱。

### 桌面会话持久化与边界

- **可信状态目录与实例隔离**：桌面插件 `core.harness.hm` 仅从受信任的 `kernel.paths.dataDir` 派生独立会话目录（`<dataDir>/hm-cli/sessions/inst-<哈希>`），按引擎实例隔离存储检查点，并在存在可信目录时声明 `sessionResume: true`。路径使用实例标识哈希生成，避免原始实例 ID 造成路径穿越或保留名冲突。
- **配置边界**：桌面插件不接受工作区文件、前端配置或 `HM_STATE_DIR` 覆盖状态目录；未传入 `stateDir` 的独立 `HmAdapter` 保持无状态（`sessionResume: false`）。`HM_API_KEY` 仅在内存中传递给匹配的本机 worker，绝不写入检查点或状态文件。
- **恢复行为与权限保护**：会话关闭、热句柄回收或桌面重启后，`session-runtime-default` 下发已绑定的 `nativeSessionId` 时，`HmAdapter` 会向 worker 请求恢复并严格校验返回同 ID 且 `resumed === true`。关闭会话时会先通知 worker 退出并等待其释放会话锁，以便关闭后立即重开。原有无状态新建、上下文交接（`prompt_envelope`）、桌面审批策略与事件转发保持不变；`strictReadOnly` 会话强制锁定为只读 `plan` 模式，不可被 `sendTurn`、`updateConfig` 或 `syncPermissionMode` 放大权限。
- **中断恢复与只读核查**：若上一轮在 `edit_file` 或 `run_command` 结果确认前中断，恢复时仅通过诊断日志发出一次告警（避免与首轮 worker 告警重复），且下一轮在代码层强制降级为只读核查；核查成功后恢复原策略，核查失败则保留只读保护并在后续核查轮继续告警。
- **宿主停止终态确认**：`HmAdapter` 通过可选句柄能力 `interruptConfirmed` 接入默认会话运行时，宿主在发起中断后立即撤销旧审批并等待驱动真实终态及相应事件落库（不把 `turn/cancel` 回执误判为已取消）。若确认超时或 worker 异常退出，宿主返回明确冲突错误、仅落库一次 `turn.failed`（保持 `error` 状态而不伪造 `turn.cancelled` 或强行切回 `idle`）、释放失效句柄并避免误报编排取消，且绝不宣称已自动回滚。

### 桌面原生子代理桥接（`HmAdapter` + Worker 反向 JSON-RPC）

`HmAdapter`（`packages/daemon/src/harnesses/hm-adapter.ts`、`hm-orchestrator-bridge.ts`）与 `worker --stdio`（`packages/hm-cli/src/orchestrator-tools.mjs`）已打通面向 HarnessMate 编排器的原生子代理桥接：

- **传输声明与租约隔离**：`HmAdapter` 声明 `pluginMcpTransport = 'http'`，仅复用宿主通过 `config.pluginMcp` 注入的会话租约，由 daemon 直接向精确本机地址 `http://127.0.0.1:<port>/api/v1/plugin-tools` 发送 `POST` JSON-RPC `tools/list` 与 `tools/call`。Bearer 令牌仅用于 daemon 本地请求头，绝不从环境变量猜测、绝不接受前端/模型端点、绝不跟随 HTTP 重定向，也绝不传给 worker 或模型；响应受字节上限、超时、请求 ID 校验、仅 `text` 内容与令牌回显脱敏约束。
- **能力语义与无感退化**：`capabilitiesV2.subagents` 保持 `false`（不静态宣称所有无租约/独立/禁用编排器会话都具备委派能力）；仅当发现到至少 1 项同名且结构合法的 6 项原生编排工具（拒绝重复与非编排工具）、将脱敏后的安全描述符通过 `initialize.orchestratorTools` 交给 worker 且握手返回 `orchestratorAvailable === true` 时，句柄才返回 `pluginMcpAvailable = true`。无租约、`strictReadOnly`、编排器插件禁用或发现失败时自动退化为普通 CLI，不影响会话创建。独立 CLI（`hm run` / `hm doctor`）永不暴露或调用子代理工具。
- **只读、恢复核查与模式切换**：`strictReadOnly` 会话不执行发现且永久禁用子代理桥接；普通 `plan` 模式与崩溃恢复只读核查轮在 worker 执行层和 daemon 桥接层双向阻断全部 6 项子代理工具；显式切换权限模式（如 `plan` ↔ `manual`）后受最新权限约束，切回 `plan` 时立即撤销当前轮授权并中断在途 HTTP 调用。
- **反向请求校验与单次审批绑定**：daemon 仅处理 `orchestrator/call`，严格校验 `hm-orch-<UUID>`（防重复请求 ID）、当前未撤销的活动 `turnId`、对应 `tool.call.started`（`toolKind: 'subagent'`）的 `toolCallId`/`name`、已发现白名单及有界参数形状。读操作（`hm_list_harnesses`、`hm_list_subagents`、`hm_get_subagent_result`）可直接转发；变更操作（`hm_delegate_task`、`hm_send_to_subagent`、`hm_stop_subagent`）必须先经由现有宿主手动/自动审批策略批准 `allow_once`，并精确绑定本轮 `approval.requested` 的 `toolCallId`、`name`、`input` 与 `nativeRequestId`，单次消费，拒绝未批、篡改参数、重复提交、跨轮或迟到调用（绝不仅信任 worker）。宿主在转发 `approval/resolve` 前预先登记单次授权，避免与反向请求到达顺序产生死锁；取消、拒绝、切换只读、终态与释放句柄均立即撤销授权并中止在途 HTTP 请求。
- **错误与未知结果语义**：网络失联、超时、5xx、响应超限、ID 不匹配或非文本/无效 MCP 结果返回 `result: { outcome: 'unknown', text }`，触发 worker 立即结束本轮以防止重放且绝不自动重试变更；明确的租约/参数/工具拒绝或重定向拒绝返回 `{ isError: true, text }`。事件日志与检查点均不保存完整子任务正文或凭据。

### 桌面恢复失败处理

当请求恢复已有原生会话时，驱动不会静默新建替代会话或覆盖旧检查点，而是明确报错并中止打开：

- **缺少检查点（含升级前 P0 旧会话）**：如果找不到对应 UUID 的本地检查点（例如升级前创建的旧会话尚未写入本地检查点，或数据目录已被清理），请新建会话，或在当前会话中重置原生会话绑定后开启新线程继续。
- **必需恢复缺少 ID 或处于无状态模式**：当请求强制恢复却未提供有效 UUID，或独立驱动未配置可信 `stateDir` 时，直接拒绝打开。
- **范围不匹配**：当工作目录、`baseUrl` 或 `model` 与原检查点不一致时，报错指明不匹配项；请恢复一致配置或新建会话。
- **会话锁冲突**：当同一会话仍被其他窗口或进程占用时，拒绝并发写入；请关闭占用进程后重试。
- **权限或目录异常**：当状态目录无读写权限、位于只读文件系统、为符号链接/非目录或检查点损坏时，明确提示检查数据目录权限或新建会话。

### 工作区快照与命令证据（执行层）

`packages/hm-cli/src/snapshot.mjs` 提供独立导出的 `captureWorkspaceSnapshot(cwd, options?)`，仅使用 Node 内置库，不运行项目代码、不依赖也不调用外部 `git` / shell / hooks / diff。

- **快照覆盖范围**：
  - **纳入**：工作区内按稳定字典序（UTF-16 码元顺序）排列的常规源码文件（含未跟踪源码）、配置文件、锁文件以及安全模板文件（如 `.env.example` / `.env.sample` / `.env.template`），对规范化相对路径、字节长度与实际文件内容做 SHA-256 摘要；当工作区内存在本地 `.git` 目录（或指向工作区内部的 `gitdir`）时，只读解析本地 `HEAD`（支持 loose ref、`packed-refs`、detached HEAD 与 unborn 分支）并混入摘要，非 Git 目录和外部 worktree 同样可工作（不跨出工作区边界）。
  - **排除（规则跳过，仍可返回 `complete`）**：`.git`、`.hg`、`.svn`、`.harnessmate`、`node_modules`、`.pnpm-store`、常见构建/缓存/虚拟环境目录（`dist`、`build`、`out`、`coverage`、`.nyc_output`、`.cache`、`.turbo`、`.parcel-cache`、`.vite`、`.next`、`.nuxt`、`.svelte-kit`、`.angular`、`.gradle`、`bower_components`、`.venv`、`venv`、`__pycache__`、`.pytest_cache`、`.mypy_cache`、`.ruff_cache`、`.tox`）、缓存杂项文件（`.DS_Store`、`Thumbs.db`、`*.tsbuildinfo`、`.eslintcache`、`.stylelintcache`）、以及常见敏感目录与凭据/私钥文件（`.ssh`、`.aws`、`.gnupg`、`.kube`、`.docker`、`.azure`、`.gcloud`、`.vault`、`.config/{gcloud,gh,helm}`、`.env*` 除安全模板外、`*.pem`/`*.key`/`*.p12`/`*.pfx`/`*.jks`/`*.keystore`/`*.kdbx`/`*.ppk`/`*.ovpn`、`id_rsa`/`id_ed25519` 等与 `credentials.json`/`secrets.*` 等）。
  - **不覆盖空目录、文件权限位与工作区外目标**：符号链接与 Windows 目录联接（junction）绝不跟随；遇到非忽略路径上的链接/特殊节点、文件数/字节数/单文件大小/目录深度/时间上限（默认 `maxFiles=4000`、`maxTotalBytes=64 MiB`、`maxFileBytes=4 MiB`、`maxDurationMs=1500ms`、`maxDepth=32`）、读取失败、扫描期间文件或目录并发变化、或信号取消时，一律保守标记为 `partial` 或 `unavailable` 并省略 `digest`，绝不假报 `complete`。
  - **返回结构与隔离**：仅返回 `{ status: 'complete' | 'partial' | 'unavailable', digest?: string, fileCount: number, reason?: string }`，其中 `reason` 仅使用固定低基数错误码，绝不输出文件清单、路径、原文或凭据。
- **命令证据（`tool.call.completed.commandEvidence`）**：
  - 结构为 `{ version: 1, exitCode: number | null, outcome: 'exited' | 'timeout' | 'cancelled' | 'output_limit' | 'spawn_error' | 'unknown', before: Snapshot, after: Snapshot }`。
  - `exitCode` 与 `outcome` 严格来自子进程真实退出事件与终止状态，绝不从 stdout/stderr 文本解析；**`exitCode === 0` 仅代表进程正常退出，不代表语义正确或测试覆盖充分**。
  - 进程退出确认后立即清理未完成副作用标记再采集 `after` 快照，即使后快照失败或中途取消也不会丢失已确认退出结果或阻塞命令生命周期。直接调用 `executeTool` 默认关闭快照采集，可通过可选 `captureCommandEvidence: true` 或自定义 `captureSnapshot` 回调开启。

### 任务账本与 V10 验证记录展示

- **展示入口与视图边界**：V10 侧边栏“任务”选项卡在“任务账本”下方增设“验证记录”区域，复用 `session.ledger.v1`（`get`）读取当前会话 `SessionTaskState.verifications`，最新记录优先展示且可折叠更早记录；`DataPanel` 的 `verifications` 列复用同一精简判读逻辑并遵守单轮历史视图边界。
- **结构化判读与重验提醒**：结构化 `commandEvidence` 始终优先于原始输出文本或旧状态字段。退出码 `0` 仅显示“命令正常退出，测试断言未核实”，绝不宣称测试通过；非零退出码、超时、输出超限与启动失败显示失败；取消或未知结果保守标注。`freshness: 'changed'` 突出提示“需重验”，区分“命令执行期间变化”与“验证后后续变化”；`unknown` 或快照不完整保守提示输入未确认；`unchanged` 仅说明执行前后记录的输入一致，不保证当前磁盘仍有效。
- **脱敏、兼容与只读刷新**：展示命令统一压为单行、限制长度并对常见令牌/环境变量脱敏；可显示快照文件数，不显示 `digest`、原始命令输出或密钥；缺少 `commandEvidence` 的旧记录保持兼容，异常结构不崩溃也不误报通过。仅当“任务”选项卡打开时响应本会话 `task.state_updated` 事件合并刷新，并支持手动“刷新账本”；刷新仅重读账本历史记录，不执行命令，也不做实时磁盘比对或后台轮询。
- **按需工作区比对（`session.ledger.v1.compareInputs`）**：`core.task-ledger` 在 `session.ledger.v1` 上提供只读方法 `compareInputs(sessionId)`，严格遵循会话归属校验与可信服务端会话 `cwd`，不接受客户端传入路径/命令/文件名/快照，仅读取已有账本且不新建、不写回、不改写旧验证状态，也不执行命令、模型或审批。当不存在可用完整证据时不扫描磁盘；存在可比对记录时复用 `packages/hm-cli/src/snapshot.mjs` 的 `captureWorkspaceSnapshot`（沿用默认时间/文件上限与敏感文件过滤），每次显式操作最多扫描一次并合并同会话并发请求。仅当存在有效证据、未标 `changed` 且执行前/执行后/当前三次完整快照全部匹配时返回 `match`（已标 `changed` 不可洗回，缺失或不完整保守返回 `unknown`，不回传原始文件、路径或 `digest`）；若扫描期间账本版本变化则丢弃过期结果。V10 验证记录卡片提供独立的“比对当前工作区”按钮（仅存在可比对记录时可用，保留“刷新账本”），仅在点击时比对，按原数组索引 `originalIndex` 关联排序后的记录，展示比对时间、加载/降级/错误提示及逐行状态（“比对时输入一致”“当前输入有变化，需重验”“无法确认”，绝不宣称测试通过），在会话切换、账本版本变化、刷新、失联或卸载时清除并忽略旧结果，不轮询且兼容不支持该方法的旧账本插件。

## 当前限制

桌面插件与独立 CLI/worker 均支持按原生会话 ID 恢复最小检查点（有限历史：最近 10 组成功对话，跨进程去重：最近 200 轮 `turnId`）、未确认副作用崩溃告警、代码层只读核查轮、执行层工作区输入快照与 `run_command` 命令证据事件，以及任务账本和 V10 中的结构化验证记录、过期重验提醒与按需只读工作区比对；桌面 `HmAdapter` 已通过本机受限租约桥接 6 项原生编排子代理工具（受只读/恢复核查门禁与单次宿主审批绑定约束）。中断后仍应先核对磁盘和进程状态，且工作区比对仅在手动点击时执行一次（不做后台轮询、文件系统监听或自动重跑）。尚未实现原生分叉（`sessionFork`）、完整操作审计日志、图片输入或非编排类插件模型工具透传。

## 离线检查

Windows 下将 TEMP、TMP 设在 D 盘。在仓库根运行以下检查。最后一组测试要求已经生成随包插件。

```powershell
node --test packages/hm-cli/test/*.test.mjs scripts/hm-cli-fixture.test.mjs
pnpm --filter @harnessmate/daemon exec vitest run tests/hm-cli-resume.test.ts
pnpm --filter @harnessmate/daemon exec vitest run tests/hm-runtime-stop.test.ts
pnpm --filter @harnessmate/daemon exec vitest run tests/hm-orchestrator-bridge.test.ts
pnpm --filter @harnessmate/daemon exec vitest run tests/hm-compare-inputs.test.ts
pnpm --filter @harnessmate/web exec vitest run tests/v10-verification-records.test.tsx
pnpm --filter @harnessmate/daemon exec vitest run tests/hm-cli.test.ts
```
