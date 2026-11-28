# 第五批（Batch 5）最终集成与验收报告

- 日期：2026-11-28
- 集成候选分支：`codex/b5-integration`（与 `codex/b5-w3-kernel` 指向完全相同的最终提交 SHA）
- 打包产物：`D:/HarnessMate/b5-tmp/w3/HarnessMate-Desktop-B5-portable.exe`（85,974,524 bytes，SHA-256 `8023142f1ce686294138c2d78b3f9968c014107cebf54c8c2d0926627f54741a`）

---

## 1. 分包合入与历史谱系

| 分包 | 负责范围 | 固定完整 SHA | 报告 |
| --- | --- | --- | --- |
| 规划共同基线 | 第五批方案与契约基线 | `9d40b5e71a8e1b6ad717cdc618982b4b312ef6a5` | [第五批方案](../../plugin-decoupling-batch-5-plan.md) |
| B5-W1 | 前端应用布局、导航/贡献原语、独立恢复与 `shell-lite` | `c29d82be92057a56d58bed35de533fca8d2a9f30` | [W1 报告](W1.md) |
| B5-W2 | 管理中心、设置、开发工具插件化、`management-lite` 与 `user.release-notebook` | `8561bb569fc94d8708d8d6c21656422623225194` | [W2 报告](W2.md) |
| B5-W3 | 远程解耦、逐域 SQL、最小后端内核、可停用兼容层、`B4-PERF-01` 收口与最终集成打包 | 最终交付提交 SHA（`codex/b5-w3-kernel` = `codex/b5-integration`） | [W3 报告](W3.md) |

全部分包严格按 `9d40b5e → W1 (c29d82b) → W2 (8561bb5) → W3/integration` 线性祖先关系合入；未合并 `main`，未触碰规划基准工作树 `fix_b3_a8_performance` 或第四批分支。

---

## 2. B5-A1–A12 最终验收状态

| 编号 | 验收要求 | 最终状态 | 最终新候选证据 |
| --- | --- | --- | --- |
| **B5-A1** | 默认布局与外部 `shell-lite` 走同一加载/绑定路径；切换后真实会话、文件预览和后台轮次可用 | **PASS** | `b5-w1-application-plugins.test.ts` + `b5-w1-shell-decoupling.test.tsx` 在根 `pnpm test` 全通过；`hm.plugin.shell-default` 与 `hm.plugin.shell-lite` 共用 `ApplicationEntryHost` |
| **B5-A2** | 导航/页面/快捷键/菜单贡献可注册撤销；文件 URI/中文/行号进侧栏，业务关闭后明确不可用 | **PASS** | 根 `pnpm test`（`b5-w1-shell-decoupling.test.tsx`, `b5-w1-application-plugins.test.ts`）通过；W1 剩余 `LEGACY_SHELL_BRIDGE_ADAPTERS` 已全部清零 `[]` |
| **B5-A3** | 设置、插件中心、来源与配置归普通插件；外部管理可改绑定、启停和修订回退 | **PASS** | 根 `pnpm test`（`b5-w2-management.test.ts`, `b5-w2-management.test.tsx`）通过；`vite.management.config.ts` 零 `app-store` 传递依赖 |
| **B5-A4** | 需求→生成→构建→安装→预览→热加载/必要重启开发链完整，错误和取消可恢复 | **PASS** | 根 `pnpm test`（`b5-w2-management.test.ts`, `plugin-builder-v2.test.ts`, `plugin-studio.test.ts`, `plugin-replay.test.ts`）全通过；旧生成/重放路由归可停用 `hm.plugin.legacy-compat` 转发 |
| **B5-A5** | 配对、设备、撤销、远程订阅归普通远程插件；真实设备身份离线协议测试与物理手机分列 | **PASS（离线/本机协议实测；物理手机保留未验证）** | `b5-w3-remote-and-kernel.test.ts` + 真实 B5 EXE 验收：回环防掩盖 401、撤销断 WS `4001`、停用断 WS `4002`、零 `localToken` 泄露、`hm.plugin.remote-lite` 替换通过 |
| **B5-A6** | 新数据目录 + 空组合：不建领域表、不加载业务模块、不启动领域定时器/子进程；仅内核与恢复 | **PASS** | 真实 B5 EXE `/api/v1/diagnostics/kernel`：仅 6 张内核表、0 in-process 入口、0 隔离实例、0 authProviders、0 httpRoutes，渲染 `KernelRecoveryView` |
| **B5-A7** | 已有数据副本 + 空组合：旧表和数据保留，业务停用；恢复组合后原 ID/绑定继续使用 | **PASS** | 真实 B5 EXE 实测：43 张旧表完整保留、0 业务加载；恢复 `builtin` 后原会话 `sess_de77f277f475` 完整读回 |
| **B5-A8** | 空组合、坏布局版本、管理自停用、重启均可独立恢复；恢复视图不导入业务 store/ModalHost | **PASS** | `b5-w1-shell-decoupling.test.tsx` + 真实 B5 EXE 实测（空组合、绑定 `broken.nonexistent.shell`、停用 `hm.plugin.management-default` 均独立恢复） |
| **B5-A9** | 内核启动/构建依赖图及所有权表无默认领域 factory/fallback；业务兼容入口随插件启停 | **PASS** | `daemon-kernel-metafile.json`（443 inputs / 28 禁用规则 / 0 违规）+ Vite `kernel-root-ownership-check` + `W3.md §3` 全量所有权表 + 停用 `hm.plugin.legacy-compat` 返回 404 |
| **B5-A10** | `B4-PERF-01` 和新候选原性能预算逐项判定，三次原始证据 | **PASS** | [performance-summary.json](evidence/performance-summary.json)：`firstSegmentProxyMs` 中位数 **53 ms**（≤158.4 ms，vs B2 -63.19%），9 项可比指标全优于 B2，所有绝对预算全通过；默认 GPU 单列记录 |
| **B5-A11** | 最终标准检查、受影响 B1–B4 回归、外部示例和项目目录外 EXE 运行记录 | **PASS** | `pnpm contracts:check`、`pnpm build`、`pnpm typecheck`、根 `pnpm test`（108 文件 / 539 用例全过）、`git diff --check` 全 0 退出；EXE 独立运行于 `D:/HarnessMate/b5-tmp/w3/` |
| **B5-A12** | 真实 B4 EXE 读回 B5 新写数据副本；分层回退记录 | **PASS** | 真实 B4 EXE 成功启动并读回 B5 在种子副本上新写的会话 `sess_61960912102b`（6 条事件）、工作区绑定、配对设备 `dev_ec5d75ccbfcd` 与风控规则 `custom.b6248273`；原种子库 SHA-256 零变动 |

---

## 3. 受影响 B1–B4 核心链路回归摘要

本批未重跑第四批整套手工验收，但最终根 `pnpm test`（69 个 daemon 测试文件 + 37 个 web 测试文件 + 2 个 protocol 测试文件）覆盖并全量通过了受影响的 B1–B4 自动化链路，包括：

- **B1**：`b1-01-service-resolution.test.ts`、`b1-03-history-import.test.ts`、`b1-04-search-fts.test.ts`、`b1-05-workspace-ui.test.tsx`、`plugin-p3-isolation.test.ts`（已修复 W2 遗留失败）。
- **B2**：`b2-w1-workspace-tools.test.ts`、`b2-w2-session-assistance.test.ts`、`b2-harness-pages.test.ts`、`terminal-workspace.test.ts`、`triage-inbox.test.ts`。
- **B3**：`b3-w1-session-data-runtime.test.ts`、`b3-w2-drivers-collaboration.test.ts`、`b3-chat-transport.test.ts`、`multi-harness-orchestrator.test.ts`、`unified-context-bridge.test.ts`。
- **B4**：`b4-w1-agy-plugin-group.test.ts`、`b4-w2-requests-view.test.tsx`、`b4-w3-trusted-module-and-pagination.test.ts`、`agy-np02`–`agy-np17` 全部原生运行时与权限测试、`daemon.test.ts`。

---

## 4. 关键性能与回退结论速览

- **性能正式对比 (`--disable-gpu`, 3 次)**：
  - `firstSegmentProxyMs`: **53 ms**（66 / 41 / 53 ms，上限 158.4 ms，vs B2 144 ms 改善 **-63.19%**，正式关闭 `B4-PERF-01`）
  - `historyReadyMs`: **854 ms**（上限 1290.3 ms，vs B2 -27.20%）
  - `pageReceiptToRenderedP95Ms`: **40 ms**（每次 ≤ 51 ms，上限 100 ms）
  - `exactRuntimeReceiveToRenderedP95Ms`: **82 ms**（每次 ≤ 104 ms，上限 200 ms）
  - `maxUpdateGapMs`: **262 ms**（每次 ≤ 428 ms，零 >500 ms 停顿）
  - `totalHeapAfter`（预 GC）: **18,119,996 B**（上限 24,133,564 B，vs B2 -17.41%）
  - 9/9 `comparableMetrics` 全部满足 ≤ +10% 回归预算；B2/B3/B4 原始 JSON 证据原样保留。
- **默认 GPU 单列 (`b5-gpu-1`)**：`firstSegmentProxyMs: 85 ms`、`pageP95: 42 ms`、`exactRuntimeP95: 184 ms`、`totalHeapAfter: 17.58 MB`；出现 1 次驱动发送间隔抖动导致 `maxUpdateGapMs: 590 ms`（页面最长任务仅 97 ms），如实单列记录。
- **便携 EXE 与 B4 回退**：`D:/HarnessMate/b5-tmp/w3/HarnessMate-Desktop-B5-portable.exe`（85,974,524 bytes，SHA-256 `8023142f1ce686294138c2d78b3f9968c014107cebf54c8c2d0926627f54741a`）；真实 B4 EXE 回退读回通过（`D:/HarnessMate/b5-tmp/w3/acceptance/exe-acceptance-summary.json`）。

---

## 5. 保留未验证边界

- 真实联网云端 CLI / OAuth 多账号：未实测（保留未验证，不以 mock 替代）。
- 真实物理手机 / 真实跨机局域网 / Tailscale：未实测（已完成真实设备令牌、回环防掩盖、WS 订阅与 `4001`/`4002` 撤销实测）。
- 进程外副作用（文件写入、Git 操作、网络调用）：不宣称随插件停用或组合回退自动撤销。
- `main` 分支合并与正式代码签名分发：不在本批交付范围，交回规划会话决策。
