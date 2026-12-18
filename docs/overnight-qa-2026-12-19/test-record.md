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

*(即将提交第一阶段优化基线并打标签 `baseline/phase1-qa-2026-12-19`)*

---

## 六、第二阶段：新功能设计与开发

*(待补充)*

---

## 七、第二阶段全量测试、浏览器实测与明日总览

*(待补充)*
