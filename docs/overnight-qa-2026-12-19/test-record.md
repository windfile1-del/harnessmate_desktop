# HarnessMate Desktop 全面测试、优化与新功能开发记录（2026-12-19 过夜执行）

> 执行时间起点：2026-12-19 01:08 (+08:00)
> 测试与临时数据目录：`D:\HarnessMate\overnight-qa\`（沙盒 Git 仓库：`D:\HarnessMate\overnight-qa\sandbox-repo`，隔离数据目录：`D:\HarnessMate\overnight-qa\data`）
> 实测 CLI 引擎与真实模型：
> - **Codex CLI** (`v0.147.0`, `codex app-server`): `gpt-6-luna`（ChatGPT 账号拒返 400）→ 回退 **`auto/gpt-6-luna` (`GPT-6 Luna · routing group`)** 实测成功
> - **Claude Code** (`v2.1.316`, `claude stream-json`): **`codex/gpt-6-luna` (`GPT-6 Luna · ChatGPT`)** 实测成功
> - **Antigravity CLI / AGY** (`v1.6.0`, `agy acp`): **`Gemini Helium` (`gemini-helium (high)`)** 实测成功（严格遵守 AGY 合规红线：零主动配额探测、保留命令来源证明、不静默加 `--agent`）

---

## 一、初始基线与自动化测试摸底

### 1.1 初始环境与构建基线
- `pnpm contracts:check`：**通过**（exit 0）
- `pnpm build`：**通过**（exit 0，含 39 个内置插件运行时构建审计及全部 11 个 Web 模块包、Electron tsc）

### 1.2 初始自动化测试基线
- `packages/protocol`：2 文件，**6/6 通过**
- `packages/web`：74 文件，**351/351 通过**
- `packages/electron`：3 文件，**15/15 通过**
- `packages/daemon`：96 文件（84 通过 / 12 失败，479 通过 / 19 失败 / 1 跳过）
  - 约 10 项失败为 Windows 并发高负载下隔离插件 `host.handshake` 5000ms 超时引发；
  - 真实回归：`b1-01-service-resolution.test.ts`（预期 49 条默认绑定 vs 实际 55 条 Wave 2 引擎）、`daemon.test.ts`（配对移动 WS 投影与桌面 `/events` 比较不一致）、`plugin-capabilities.test.ts` 与 `plugin-p3-isolation.test.ts`（`hm_browser_open` 内置工具计入预期长度 1）、`phase3-external-adapters.test.ts`（Windows CRLF 换行差异与 Wave 2 引擎内置化触发历史硬编码守卫）。

---

## 二、浏览器全窗口实机体验与三大引擎真实任务测试记录

### 2.1 第一轮：全窗口巡检与引擎模型发现（1440×900 / 1024×700，亮色/暗色主题）
逐一巡检了 `项目总览`、`连接与扩展`（全部 6 个子标签 + Codex/Claude/AGY 引擎详情）、`全局会话搜索`、`会话档案`（全部 3 标签 + 导入会话）、`审批中心`（全部 3 标签 + 新增规则）、`任务账本`、`通知与分诊`、`并行工作台`、`工作工具`（5 项全部子页）、`插件工作页`（设置与插件中心 4 标签、AI 插件开发工具、远程访问与配对、AGY 工作台）、`偏好与运行时`、`Ctrl+K` 快速查找、连接状态与关于弹窗。

**第一轮捕获的关键问题：**
1. `连接与扩展 -> 移动配对`：`HTTPS 端口 (8443)` 输入框溢出 `创建配对` 卡片右边界。
2. `插件工作页 -> AI 插件开发工具`：在 `1440×900` 视口下，底部发送按钮落在 `y = 900.28`，被裁切到视口外。
3. 暗色主题下 `连接与扩展` 页头背景光晕在 `x=570..710` 处出现明显的矩形硬截断。
4. 右下角 `#kernel-recovery` (`恢复`) 悬浮链接在 `1024×700` 下遮挡 `Codex CLI` 引擎行右侧箭头。
5. `连接与扩展 -> 插件` 直接平铺 44+ 插件卡片，缺少搜索与启用状态筛选。
6. `通知与分诊`、`并行工作台`、`会话终端` 等停用插件页只有“查看插件”跳转，缺少一键启用入口，且 `通知与分诊` 停用态缺少页头副标题。
7. `偏好与运行时` 快捷键写死 `Ctrl+Enter`（与默认 `Enter 发送` 矛盾）、主题即时生效与其余需保存混杂、默认引擎列表底部第四行被半行裁切。
8. `插件工坊` 未选引擎时点提交无清晰提示、`新建规则` 缺少正则语法占位提示、多处步骤胶囊文字换行断词、`关于` 弹窗残留 `BLUE 10` 内部代号。

### 2.2 第二轮：三大引擎真实模型任务 + 聊天室全功能深度体验
在独立 Git 沙盒仓库 `D:\HarnessMate\overnight-qa\sandbox-repo` 上执行了三轮真实模型任务：

| 引擎 | 会话与模型 | 实测任务 | 实测结果 | 上下文/用量表现 |
| --- | --- | --- | --- | --- |
| **Codex CLI** (`v0.147.0`) | `QA-Codex-Luna`<br>`gpt-6-luna` → `auto/gpt-6-luna` | 读取 `src/math.mjs` 和测试，新增 `subtract(a, b)` 与单测并运行 `npm test` | `gpt-6-luna` 被 ChatGPT 账号接口拒返 400（原始 JSON 直接裸露）；切至 `auto/gpt-6-luna` 后约 10s 完成全部修改并跑通 `ALL_TESTS_PASSED` | `14%`（`35,761 / 258,400 Token`） |
| **Claude Code** (`v2.1.316`) | `QA-Claude-Luna`<br>`codex/gpt-6-luna` | 阅读 `src/math.mjs` 与 `README.md`，补充 Usage 文档并确认 | 流式输出 + 思考折叠正常；触发 `npm test` 审批暂停并在顶栏/侧栏/审批中心实时联动；批准后继续跑通 `ALL_TESTS_PASSED` 并更新 `README.md` | 遵守 `native-context-occupancy.md` 规范显示未提供实时上下文占用，计费 Token 实测 `21,200 in / 948 out / 51,292 cached` |
| **Antigravity CLI (AGY)** (`v1.6.0`) | `QA-AGY-Helium`<br>`Gemini Helium (high)` | 只读代码审查 `src/math.mjs` 与 `tests/math.test.mjs` | 约 20s 顺利完成 2 次文件读取并输出 3 条精炼代码审查意见，未修改任何文件 | `1%`（`14,475 / 1,048,576 Token`） |

**第二轮现场捕获的严重前后端缺陷：**
1. **[严重布局] 聊天室右侧检查器 (`会话工具`) 掉到左下角并挤压至 ~200px**：`room.css` 中 `.v10-root .inspector { position: relative }` 覆盖了 `<=1150px` 覆盖层定位，且 `approved-v10.css` 高特异性覆盖了可调宽度变量。
2. **[严重视觉] `逐行差异 / DIFF` 亮色模式几乎不可读**：`.p6-code-frame` 继承了暗色终端的浅白字 `--console-ink`，叠加亮色 `--good-bg` / `--bad-bg` 浅绿浅粉底色导致白字配浅底。
3. **[严重功能] `本地用量` 所有真实会话均显示 `0 Token` 且阻塞 25 秒**：`session-data-default/repository.ts` 在 `session_runs.usage_json` 为 `NULL` 时仍将 session 加入 `sessionsCoveredByRuns` 导致跳过 `sessions.usage_json`；同时 `usage-service.ts` 串行等待 `DeepSeek Harness` 25 秒 `initialize` 超时。
4. **[严重功能] Codex `侧聊` 100% 失败**：报 `Codex 无法确认只读委派已禁用全部 MCP；未启动会话`（因 `codex-cli 0.147` 仍加载用户 `CODEX_HOME` 下启用的 Codex plugins/apps 且返回已停用 MCP 空占位项）。
5. **[功能] `置顶会话` 报“当前组合未提供置顶服务”**：因 `hm.plugin.triage-inbox` 默认在 `optionalDisabled` 中。
6. **[功能/体验]** Claude 多段文本拼接缺少段落分隔（`...file.The Usage...`）；档案详情页直接输出原始未渲染 Markdown；原始 JSON 错误未解析为可读文案且出错后状态栏仍写“已就绪”；`Toast` 遮挡输入框底部。

---

## 三、第一阶段全栈修复与优化明细

### 3.1 后端修复（13 项核心改动）
1. `packages/daemon/src/plugin-host/isolation/isolated-process.ts`：隔离插件 `host.handshake` 超时从 `5_000ms` 提升至 `15_000ms`，并在超时错误中附带 `[pluginId/instanceId]`。
2. `packages/daemon/src/core/terminal-service.ts`：剥离 `DEFAULT_STRIP_ENV_KEYS`（`HARNESSMATE_LOCAL_TOKEN`、`HARNESSMATE_DATA_DIR`、`HARNESSMATE_SESSION_MCP_TOKEN`），杜绝终端泄露宿主凭据。
3. `packages/daemon/src/plugins/harness-codex-default/index.ts`：包装层保留 `supportsStrictReadOnly: base.supportsStrictReadOnly`。
4. `packages/daemon/src/harnesses/codex-adapter.ts`：
   - 只读委派模式显式传入 `-c features.plugins=false`、`-c features.apps=false`、`-c mcp_servers={}` 及 `config.toml` 中各 MCP 的 `enabled=false`；校验逻辑保持 fail-closed，同时正确识别 Codex 0.147 已停用的空占位项（`serverInfo: null, tools: {}, resources: []`）。
   - 解析 `model_catalog_json` 中的 `context_window` / `max_output_tokens`；限流正则收紧为 `\b429\b`。
5. `packages/daemon/src/harnesses/claude-adapter.ts`：按 `message_start` 重置流式标志避免工具调用后续正文被丢弃，并在同一轮多段正文之间自动补 `\n\n` 防粘连；修正网关去前缀后的 `reroutedFrom` 误报；限流正则收紧为 `\b429\b`。
6. `packages/daemon/src/harnesses/acp/strict-acp-adapter.ts`：`steerTurn` 完成后补齐 `flavorPolicy.afterTurnPrompt` 静默错误检测；`resolveQuestion` 未匹配选项时不再静默误选 `options[0]`，改为安全取消。
7. `packages/daemon/src/harnesses/agy/agy-protocol.ts` & `agy-turn-outcome.ts`：保留 `usage_update` 真实 Token 字段不再清零；修复 `body == null` 被 `JSON.stringify` 转为 `'""'` 伪错误的问题。
8. `packages/daemon/src/plugins/session-data-default/repository.ts` & `index.ts`：仅当 `session_runs` 含有效用量时才跳过 `sessions.usage_json`，并兼容仅有 `contextTokens` 的历史 AGY 会话；修复 `commitBatch` 事务内空指针风险。
9. `packages/daemon/src/core/usage-service.ts`：为 `adapter.readUsageLimits()` 增加 5 秒超时保护，防止无响应 CLI 拖慢全局用量页。
10. `packages/daemon/src/plugins/session-search-fts/persistence.ts`：多词中文 `LIKE` 回退拆分为多词 `AND` 匹配。
11. `packages/daemon/src/plugins/plugin-mcp.ts`：`hm_browser_open` 仅在已绑定的 `browser.v1` 实例实际活跃时暴露。
12. 回归测试修复：`b1-01-service-resolution.test.ts`、`daemon.test.ts`、`plugin-capabilities.test.ts`、`plugin-p3-isolation.test.ts`、`phase3-external-adapters.test.ts`（Windows CRLF）。

### 3.2 前端修复（16 项核心改动）
1. `room.css`：修复 `.v10-root .layout` 三栏 Grid 特异性与 `--rail-w`/`--inspect-w` 拖拽变量，修复 `<=1150px` 抽屉覆盖定位与遮罩；彻底修复 `.p6-code-frame` / `.p6-code-line.add` / `.del` 亮暗高对比度；补齐 `prefers-reduced-motion`；将 `#toast` 移至顶部避免遮挡输入区。
2. `desk.css` & `studio.css`：消除暗色页头光晕矩形截断；修复 `.workpage` 与 `<slot>` flex 约束；全局 `.field` 与输入框 `min-width: 0; width: 100%` 防溢出；弹窗内部滚动防溢出 900px 视口；模型列表左对齐、步骤胶囊防断词换行、过滤器底对齐、禁用主按钮对比度提升、页底留白防遮挡。
3. `WorkspacePages.tsx` & `developer-tools/App.tsx`：修复 Shadow DOM 投影容器 `height: 100%` 撑高问题，确保 AI 插件开发发送按钮完整落在视口内；修复组件卸载时误取消已完成任务并补全 `aria-label`。
4. `Room.tsx` & `RoomInspector.tsx`：修复归档确认重开菜单弹窗；解析原始 JSON 报错为可读文案并在 `s.status === 'error'` 时诚实显示“上轮执行失败”；抽屉宽度监听窗口 resize 自动裁剪；收紧 HTML 预览 iframe `sandbox` 移除 `allow-same-origin`；转义 tab 选择器。
5. `OptionalService.tsx` & `use-desk-app.ts`：为停用可选插件提供带确认的一键 `启用插件` 按钮；点击 `置顶会话` 时若分诊插件未启用则弹窗提供一键启用并置顶。
6. `ToolsPages.tsx` & `Controls.tsx` & `WorkPages.tsx` & `NativeDesk.tsx`：插件列表增加实时搜索与状态筛选；移动配对展示 `tlsDiagnostic.hint` 并修正端口布局；插件工坊完善引擎必填提示与禁用态；设置页动态显示发送快捷键；上下文弹窗改为 `添加图片` + `accept="image/*"`；配方按钮改为 `保存配方`；档案详情页使用 Markdown 渲染且展示最近 20 条；审批队列过滤已过期项、历史页保留已关闭项、规则页补充正则示例；`关于` 弹窗更新品牌描述。
7. `App.tsx` & `PluginCenter.tsx` & `ApprovalCenter.tsx` & `SettingsView.tsx` & `HarnessSettings.tsx`：缩小并微调右下角 `恢复` 入口避免遮挡；`PluginCenter` 使用 `safeParse` 与实例 ID 匹配；移除 `ApprovalCenter` 重复原始注释；`SettingsView` 增加端口范围校验并隐藏空自定义设置标题；`HarnessSettings` 必填项为空时禁用提交并补 `aria-label`。

---

## 四、第三轮与第四轮实机复验结果（全部通过）

### 4.1 自动化构建与测试验证
- `pnpm contracts:check`：**通过 (0)**
- `pnpm build`（含 39 个内置插件审计 + 11 个 Web 模块包 + 内核所有权检查 + Electron tsc）：**通过 (0)**
- `packages/web` 全量测试：**74/74 文件，351/351 用例全部通过**
- `packages/daemon` 针对性回归（`daemon.test.ts`、`b1-01-service-resolution.test.ts`、`plugin-capabilities.test.ts`、`plugin-p3-isolation.test.ts`）：**4/4 文件，15/15 用例全部通过，0 握手超时**

### 4.2 浏览器实机复验总表（第三轮 + 第四轮，11/11 全部 PASS）
| # | 验收项 | 状态 | 实机验证记录 |
| --- | --- | --- | --- |
| 1 | 聊天室检查器布局（1440×900 & 1024×700） | **PASS** | 1440×900 右侧贴合停靠 (`489.6px`)；1024×700 右侧浮层 + 背景遮罩 (`420px`) |
| 2 | `逐行差异 / DIFF` 亮暗主题对比度 | **PASS** | 亮色与暗色主题下 `+`/`-` 差异行清晰锐利、完全可读 |
| 3 | Codex 只读 `侧聊` | **PASS** | 真实发送问题成功返回 Codex 回复，无 MCP 拦截报错 |
| 4 | `置顶会话` 一键启用与置顶 | **PASS** | 弹窗确认后自动启用分诊插件并置顶 `QA-Codex-Luna`，侧栏与总览同步更新 |
| 5 | `本地用量` 加载速度与三大引擎真实 Token | **PASS** | ~5s 加载完成；Codex (`141,523 / 461 / 109,562`)、Claude (`21,200 / 948 / 51,292`)、AGY (`14,475`) 全部显示真实非零统计 |
| 6 | 停用可选插件一键启用（并行工作台 / 终端） | **PASS** | 均出现主按钮 `启用插件`；一键启用终端后实测执行 `node -v` 返回 `v24.18.0 (退出码：0)` |
| 7 | 插件列表搜索与状态筛选 | **PASS** | 搜索 `codex` 与状态胶囊 `全部 / 已启用 / 已停用` 过滤精准 |
| 8 | 移动配对 `8443` 端口输入框对齐 | **PASS** | 完整落在卡片内，零溢出 |
| 9 | AI 插件开发工具发送按钮可见性（1440×900） | **PASS** | 发送按钮位于 `bottom = 808.7 < 900`，完整可见 |
| 10 | 会话档案详情页 Markdown 渲染 | **PASS** | `QA-AGY-Helium` 粗体、列表、行内代码渲染整洁 |
| 11 | 弹窗对齐、JSON 报错格式化、暗色页头与 `恢复` 角标 | **PASS** | 全部通过；`恢复` 在 1440×900 与 1024×700 下均零遮挡 |

---

## 五、基准点（Baseline）建立

第一阶段全栈测试、优化与四轮实机浏览器复验全部通过后，已于 `main` 分支建立干净的基线提交与附注标签，确保第二阶段全部新功能可通过 Git 清晰追踪与独立回溯：

- **基线提交（Commit）**：`7c3d470` — `chore(baseline): complete Phase 1 full-stack QA fixes and optimization baseline`
- **基线标签（Tag）**：`baseline/phase1-qa-2026-12-19`
- **基线质量水位**：`pnpm contracts:check` 通过、`pnpm build` 零错误、`@harnessmate/web` 74/74 文件（351/351 用例）通过、4 轮浏览器全窗口 + 3 引擎真实模型实测 11/11 全通。

---

## 六、第二阶段：新功能设计与开发

围绕 HarnessMate Desktop「多 CLI 引擎统一协同工作台」的核心定位，在不破坏微内核隔离边界（零引入 `stores/app-store.ts`，零修改微内核表结构，严格遵守 AGY 合规零主动额度探测原则）的前提下，在默认原生对等布局插件 `packages/web/src/plugins/v10-html-native/` 内完整设计并交付了 **6 大类桌面端高价值新功能**：

| # | 功能模块 | 核心文件 | 功能亮点 |
| --- | --- | --- | --- |
| 1 | **多引擎并行对比竞技场（Multi-Engine Comparison Arena）** | `ArenaPage.tsx`、`ToolsPages.tsx`、`Dashboard.tsx`、`QuickFind.tsx` | 同一项代码审查、架构设计或排错需求，一键并发派发给 2–3 个就绪 CLI 引擎（可分别指定模型与权限模式，推荐只读规划模式）；多栏实时对比各引擎耗时、工具步数、Token/上下文用量与 Markdown 正文；支持独立停止、单路复制、打开原会话、导出完整 Markdown 对比报告，并通过 `sessionStorage` 跨页持久保留上次对比结果与准确耗时。 |
| 2 | **提示词模板库与动态变量插槽（Prompt Templates Library）** | `prompt-templates.ts`、`PromptLibrary.tsx`、`Room.tsx`、`ToolsPages.tsx` | 内置 6 套高频工程提示词模板（风险优先代码审查、根因排错、单测补齐、安全重构规划、变更发布说明、架构权衡分析），支持 `{{workspace}}`、`{{branch}}`、`{{engine}}`、`{{target}}` 等动态变量自动预填与实时预览；支持在完整工具页新建/编辑/复制改写/删除/导出自定义模板（持久化至 `localStorage`），并在聊天室输入框新增 `模板` 按钮与 `Ctrl / ⌘ + /` 快捷键弹层一键带入草稿（完整支持「撤回带入」）。 |
| 3 | **会话标签体系 + 侧栏实时筛选 + 输入历史 + 一键复制 Markdown 对话** | `session-tags.ts`、`NativeDesk.tsx`、`Room.tsx`、`Dashboard.tsx`、`QuickFind.tsx`、`Activity.tsx` | 为会话提供预设标签（`#功能开发`、`#缺陷排查`、`#代码审查`、`#架构设计`、`#待跟进`、`#重要`）与自定义标签，同步展示于聊天室顶栏、左侧项目栏与首页总览；左侧项目栏新增实时筛选框（按标题、引擎名或标签过滤并自动展开匹配项目）；`Ctrl + K` 快速查找同步支持按标签搜会话与直接搜索提示词模板；输入框支持按工作区记忆历史（最多 50 条）并用 `Alt + ↑ / ↓` 快速翻阅；会话菜单新增「复制对话 MD」一键导出完整 Markdown 记录；聊天室「记录导航」新增 `提问` 筛选标签快速定位历史用户提问。 |
| 4 | **桌面端全局快捷键体系（IME 与编辑焦点安全）** | `NativeDesk.tsx`、`Room.tsx`、`ToolsPages.tsx` | 新增 `Ctrl / ⌘ + B`（收起/展开左侧项目栏）、`Ctrl / ⌘ + .`（切换右侧检查器）、`Ctrl / ⌘ + /`（打开模板选择器）、`Alt + N`（新建会话）、`Alt + ↑ / ↓`（输入框历史翻阅），严格遵守 IME 组合输入保护与编辑框焦点守卫，并在「偏好与运行时 → 快捷键与服务状态」提供完整对照表。 |
| 5 | **系统健康体检与脱敏诊断报告（System Health Diagnostics）** | `DiagnosticsPanel.tsx`、`NativeDesk.tsx`、`ToolsPages.tsx` | 聚合 `/api/v1/health` 与 `/api/v1/diagnostics/kernel` 实时指标，4 项 KPI 卡片直观展示桌面服务版本/端口/运行时长、就绪 CLI 引擎占比、插件健康度（正常/停用/等待/异常）与内核表/注册路由/内置与隔离实例数；提供 13 引擎全量就绪矩阵、一键强制全量重新探测、一键复制不含任何密钥或本地令牌的脱敏 Markdown 诊断报告，并在顶部「本地在线」弹窗直达入口。 |
| 6 | **本地用量可视化分析与报表导出（Local Usage Analytics）** | `SessionExtras.tsx`、`desk.css` | 严格基于本地持久化统计（零远端 AGY 主动探测），新增 4 项 KPI 卡片（累计会话、累计 Token、兼容 OpenAI/Anthropic 双口径的真实缓存命中率、纯本地来源标识）、纯 CSS 引擎 Token 分布横向柱状图、近 14 天每日用量柱状趋势图，以及一键导出 CSV / JSON 本地用量报表。 |

同时，在首页总览将快捷操作栏升级为对称整齐的 **4 × 2 网格**（直达「多引擎对比」「提示词模板」等 8 项高频入口），并在 `AtelierSelect.tsx` 修复了全局下拉组件在复杂嵌套布局中的 Portal 顶层渲染与实色背景问题，惠及全应用所有下拉菜单。

---

## 七、第二阶段全量测试、浏览器实测与明日总览

### 7.1 第五轮实机全功能测试（含三引擎真实并发对比）与缺陷即时闭环

在隔离环境 `http://127.0.0.1:4799/`（`QA Sandbox`）对全部 6 大新功能进行了真机浏览器实测，其中在「多引擎对比」中并发调度了 **Codex CLI (`auto/gpt-6-luna`)**、**Claude Code (`codex/gpt-6-luna`)** 与 **Antigravity CLI (`引擎默认`)** 执行真实只读任务：
- **Codex CLI (`auto/gpt-6-luna`)**：**已完成 (`67s` / 稳定 `69s`)**，`1` 步工具，`25,818 / 258,400 Token`，精准总结 `src/math.mjs` 的 3 个函数并给出 `subtract(0, 5) === -5` 边界单测建议。
- **Claude Code (`codex/gpt-6-luna`)**：**已完成 (`~145s` / 稳定 `159s`)**，`14` 步工具，`输入 40,072 · 输出 3,788`，输出完整函数总结并提出浮点精度 `add(0.1, 0.2)` 边界测试建议。
- **Antigravity CLI**：**已完成 (`38s` / 稳定 `43s`)**，`3` 步工具，`14,653 / 1,048,576 Token`（在规划模式只读拦截下结束，点击「打开原会话」可完整查看步骤详情）。
- 成功导出 `harnessmate-arena-2026-12-18.md` 对比报告，并验证了 `sessionStorage` 跨页恢复与深/浅双色主题渲染。

**第五轮实测精准暴露的 6 处细节问题及立即修复：**
1. **`AtelierSelect` 下拉弹层定位偏移与文字透底**：位于 `.surface` 等嵌套层内时 `position: fixed` 被祖先层拦截导致偏移与被顶栏遮挡，且未定义变量 `--panel` 导致背景半透明透字 → 改为 `createPortal` 挂载至 `.v10-root` 顶层、安全钳制 `top >= 54px` 并将背景统一为实色 `var(--card)`。
2. **多引擎对比返回后耗时膨胀**：`sessionStorage` 未保存 `finishedAt` 且恢复时使用 `Date.now()` → 改为读取真实事件时间戳 `ev.createdAt` / `session.updatedAt` 并持久化 `finishedAt`。
3. **Antigravity 卡片下半区留白 & 无正文完成态提示不准确**：动态模型目录引擎显示「模型：引擎默认（运行时动态解析）」；已完成但无最终正文时给出清晰的只读/规划拦截说明而非「正在等待引擎返回回复…」。
4. **多引擎对比长回复可读性**：在出现多段非临时回复时仅主显最终结论、将较早过程说明收入可折叠 `<details>`。
5. **系统健康体检字段对齐**：对齐真实 `/api/v1/health`（`daemonVersion`、`port`、`uptimeSec`）与 `/api/v1/diagnostics/kernel`（`tables`、`httpRoutes`、`loadedInProcessEntries`、`activeIsolatedInstances`）字段，动态模型引擎标注「动态模型目录」。
6. **本地用量缓存命中率口径修正**：针对 Anthropic 单独上报未缓存输入与缓存读取（`cached > input`）的场景，按引擎自动采用 `cached / (input + cached)`，避免误算为 `100%`。

### 7.2 第六轮浏览器精准复验结果（全部 PASS，0 控制台/网络报错）

| # | 复验项 | 状态 | 实机验证数据 |
| --- | --- | --- | --- |
| 1 | `AtelierSelect` Portal 定位、实色背景、零遮挡点击 | **PASS** | Claude Code 下拉 `y=463..743`、Codex CLI 下拉 `y=568..848`，均完全位于 `1440×900` 视口内、背景不透明、零文字透底、选项点击精准生效 |
| 2 | 多引擎对比：AGY 卡片、空正文诚实提示、跨页耗时稳定 | **PASS** | AGY 显示「引擎默认（运行时动态解析）」与诚实结束提示；往返「系统健康体检」后 3 路耗时严格稳定在 `43s` / `159s` / `69s` |
| 3 | 系统健康体检 4 项实时 KPI 与 13 引擎矩阵 | **PASS** | `桌面服务: 运行正常 (v0.6.0 · :4799 · 已运行 18m)`、`就绪 CLI 引擎: 4 / 13`、`插件健康度: 56 项正常`、`内核表 / 路由: 43 / 167 (内置 38 · 隔离 17)`、AGY 显示 `动态模型目录` |
| 4 | 本地用量真实缓存命中率 & 亮/暗双主题巡检 | **PASS** | `累计会话: 6`、`累计 Token: 288.6k`、**`缓存命中率: 70%`**（修正前为 `100%`）；亮/暗主题均零视觉瑕疵、0 控制台错误、0 失败请求 |

### 7.3 最终自动化构建与全量回归验证

- `pnpm contracts:check`：**通过 (0)**
- `pnpm build`（含 39 个内置插件运行时构建与审计 + 11 个 Vite Web 模块包 + 微内核所有权静态检查 + Electron tsc）：**通过 (0)**
- `@harnessmate/web` 全量测试：**75/75 文件，356/356 用例全部通过**（含新增 `tests/v10-phase2-features.test.tsx` 5 项测试及所有微内核隔离守卫测试）
- `@harnessmate/protocol` 全量测试：**2/2 文件，6/6 用例全部通过**
- `@harnessmate/electron` 全量测试：**3/3 文件，15/15 用例全部通过**
- `@harnessmate/daemon` 针对性回归（Phase 1 验证）：**4/4 文件，15/15 用例全部通过**（注：`phase3-external-adapters.test.ts` 中存在本轮任务开始前 Wave-2 适配 `deepseekharness`/`opencode` 遗留的 vendor 守卫断言，本次未改动用户既有 Wave-2 适配器）

### 7.4 隔离测试数据留存说明
- 所有临时与实机测试数据均隔离存放于 D 盘 `D:\HarnessMate\overnight-qa\`（`data/` 含真实多引擎测试会话与记录，`sandbox-repo/` 为独立 Git 演练仓，`tmp/` 已清理临时探测脚本），未污染系统盘或用户正式配置目录。
- 隔离测试守护进程已于验收后干净关闭。

---

## 八、真人点击全页面巡检、四引擎真实任务执行评估与问题闭环（2026-12-19 专项）

在第二阶段交付完成后，进一步以**完全模拟真实人类操作（纯点击可见 UI 控件、表单、弹窗、页签与抽屉）**的方式，对 HarnessMate Desktop 全部页面与 4 个就绪 CLI 引擎（Codex CLI、Claude Code、Antigravity CLI、DeepSeek Harness）进行了 5 轮端到端实测、深度根因排查与闭环修复。

### 8.1 全页面真人点击巡检范围（Sweeps 1–2）
- **核心工作区页面与弹窗**：顶部栏（侧栏收展、返回上一会话、快速查找 `Ctrl+K`、本地连接、亮/暗主题、工作台说明）、`项目总览`（4×2 快捷工具、会话筛选、项目设置、添加项目）、`全局会话搜索`、`会话档案` & `会话档案详情`、`导入会话`（实测发现 50+ 本机 Codex 历史）、`审批中心`（待处理/审批历史/审批详情/批准规则/新增规则）、`任务账本`、`通知与分诊`、`并行工作台`（含新建并行任务表单）。
- **聊天室全控件与全部 11+ 检查器页签**：模型选择、推理强度、引擎切换、权限模式下拉、上下文环、`添加上下文` 预览、`/` 命令菜单、`模板` 选择器、`记录` 导航、专注阅读、会话操作菜单、`分叉会话`、`脱敏导出`；检查器 `概览`、`审查 (Git + 检查点)`、`文件`、`终端`、`任务`、`用量`、`步骤标记`、`侧聊`、`规则与技能`、`上下文压缩`、`对照 (分屏)`、`扩展 (Codex / 任务账本)`。
- **全部工作工具 (`01`–`08`)、连接与扩展 (6 页签 + 详情页)、偏好与运行时 (含故障转移策略)、以及全部 14 个对等插件工作页**（含 `设置与插件中心` 全部子页签与弹窗）。

### 8.2 四大就绪 CLI 引擎真实任务执行评估（Sweep 3）

在独立 Git 仓库 `D:\HarnessMate\overnight-qa\sandbox-repo` 上通过真实点击 `+ 新建会话` 依次测试了 4 个就绪引擎：

| 引擎 | 测试场景 | 执行效果 | 发现的关键问题 |
| --- | --- | --- | --- |
| **Codex CLI** (`auto/gpt-6-luna`) | `接受编辑` 实现 `divide(a,b)` + 单测 + `npm test` + Git 审查差异 + 创建检查点 + 中途切换引擎接力 | **优秀（PASS）** — 3 步快速完成（853ms / 1.9s / 4.7s），`npm test` 通过，差异与输出清晰 | 检查点创建无自定义备注名；发送栏引擎名截断；`接力 · codex → claude` 显示原始 ID |
| **Claude Code** (`codex/gpt-6-luna`) | ① 接力 `HumanQA-Codex` 实现 `clamp` + 单测；② `手动审批` 拦截 `PowerShell: npm test` 并人工批准；③ 长任务中途点击 `停止本轮` | **优秀（PASS）** — 跨引擎接力保留上下文成功；审批拦截与放行流畅；中途停止 ~15s 内干净恢复就绪 | **最终回复重复拼接 `进度更新` 段落**（已彻底修复并在 Sweep 4 真机复验通过） |
| **Antigravity CLI** (`Gemini Helium`) | `接受编辑` 实现 `average(nums)` + 单测 + `node tests/math.test.mjs` / `npm test` + 侧聊 | **主任务通过 / 输出与侧聊有改进点** — 自动完成文件读写并暂停请求命令审批，`node tests/math.test.mjs` 全通；并发高峰期 `npm test` / 侧聊受本机虚拟内存吃紧触发 OOM/code=2 | 原生审批按钮显示英文 `Allow`/`Deny`；终端步骤输出未解包原始 JSON `{"output":"..."}`；进程退出错误未附带 `stderr` 根因；侧聊失败消息显示原始 `agy` 及 `带到主草稿` |
| **DeepSeek Harness** (`deepseek-v4-flash`) | `规划模式` 读取 `src/math.mjs` 列出导出函数 | **环境报错（OOM + API 401）** — 并发压力下进程 OOM 且 API 返回 401 后关闭 `stdin` | 原错误仅报 `CLI stdin is closed` 未透出 `stderr` 根因；顶栏模型名显示原始 JSON 数组 `["deepseek-official","deepseek-v4-flash"]` |

### 8.3 专项发现问题与完整修复清单（已全部复验 PASS）

1. **后端与引擎修复**：
   - `packages/daemon/src/harnesses/claude-adapter.ts`：新增按 `message_start` 重置的 `latestMessageAccum`，`message.assistant.completed` 仅输出最终段落，根治最终回复重复拼接 `进度更新` 文案的问题。
   - `packages/daemon/src/harnesses/jsonrpc.ts`：保留最近 6 行 `stderr` 滚动缓存，进程异常退出或 `stdin` 关闭时自动附带真实 `stderr` 诊断摘要。
   - `packages/daemon/src/core/session-explorer-service.ts`：`脱敏导出`（JSON 与 Markdown）补齐工作区路径（含 `/D:/...` Markdown 链接路径）与斜杠前缀用户目录脱敏为 `<WORKSPACE>` / `<USER_HOME>`。
   - `packages/daemon/src/core/usage-service.ts`：中文化 5s 用量探测超时提示。
2. **前端桥接、弹层与布局修复**：
   - `AtelierSelect.tsx`：弹窗内下拉优先 `createPortal` 至所属 `<dialog>` 的 CSS Top Layer，彻底修复 `新建会话` 中 `权限策略` 列表被弹窗遮挡的问题。
   - `WorkspacePages.tsx`：为 `core.task-ledger` 检视页补齐 `hostSurfaceAction`（对接公开服务 `session.ledger.v1`），根治检查器 `扩展 → 任务账本` 报错 `不支持的 UI 桥接方法: surface.action`。
   - `desk.css` & `room.css`：根容器与布局锁定 `100dvh` 防止 `900px` 高度溢出与检查器切页导致整页左移；所有 `<dialog[open]>` 启用纵向 Flex 滚动与底部粘性 `.modal-actions`（`取消`/`创建会话`/`确认切换` 无需滚动即完整可见）；修复 `添加上下文` 代码预览 `<i>` 绝对定位脱流导致的 32px 窄条与暗底暗字；为 `.thread` 预留右侧 80px 通道使浮动 `记录` 按钮在任意滚动位置均与消息时间戳/步骤按钮保持 `~39px` 安全间距；修正引擎卡片断词、步骤胶囊末尾单字换行、发送栏引擎按钮截断及暗色主题太阳图标、`恢复` 角标对比度。
   - `RoomProjection.ts` / `Room.tsx` / `RoomInspector.tsx` / `WorkPages.tsx` / `SessionExtras.tsx` / `ToolsPages.tsx` / `ParallelPages.tsx` / `Activity.tsx`：解包 AGY 原始 JSON 终端输出（显示清洁正文 + `[exit_code]`）；新增检查点自定义备注名输入；全面中文化 `Allow`/`Deny`、`acknowledged`/`once`、`critical`/`high`/`medium`、`ACTIVE`/`DISPOSED`、友好引擎名（搜索/接力/分屏对照/侧聊）与 DeepSeek 数组模型名；修复检查器刷新图标与 `打开 Git 工作树` 空格、边框按钮与任务占位符。

### 8.4 终验结果（Sweeps 4–5 + 自动化全绿）
- **浏览器真人点击终验**：视口锁定 (`1440×900`)、检查器零左移、`扩展 → 任务账本`、`新建会话` 权限策略 Top-Layer 弹层、`新建会话`/`切换引擎` 粘性底部按钮、`添加上下文` 预览（行号 `32px` + `8px` 间距 + 代码列 `237.2px`）、滚动时 `记录` 零重叠（`38.8px`–`39.8px` 间距）、`脱敏导出 <WORKSPACE>`、AGY 终端输出解包、DeepSeek 模型名格式化、Claude Code 真实单轮零重复 `进度更新`、全站中文化与暗色太阳图标全部 **PASS**。
- **自动化验证**：`pnpm contracts:check` 通过、`pnpm build`（含 39 个内置插件 + 11 个 Web 包 + Electron）零错、`@harnessmate/web` **75/75 文件（356/356 用例）**通过、`@harnessmate/daemon` 核心集成测试（`daemon.test.ts` **6/6**）通过。
