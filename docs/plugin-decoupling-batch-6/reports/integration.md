# 第六批（Batch 6）最终集成与验收报告

- 日期：2026-11-29
- 集成候选分支：`codex/b6-integration`（与 `codex/b6-w3-kernel` 指向完全相同的最终提交 SHA）
- 已测与打包源码 SHA：`e8b08ad099a583da1f1da09d509cf824833be487`（最终提交在其上仅追加 `W3.md` 与 `integration.md` 两份报告，未修改任何代码、契约或打包输入）
- Windows x64 便携 EXE：`D:/HarnessMate/b6-tmp/w3/HarnessMate-Desktop-B6-portable.exe`（`85,976,082` bytes，SHA-256 `ff4091091c17464cd9d7e0b26b7a94130840c7238c7d2bb5f561037a34056edf`）

---

## 1. 分包合入与完整 SHA 谱系

| 分包 | 负责范围 | 完整固定 SHA | 报告 / 清单 |
| --- | --- | --- | --- |
| 规划共同起点 | 第六批方案与基线（`codex/b6-plan`） | `c36d6bebeb855348a03b91e9f2e244f8f9d09581`（第五批源码 `091fe3f2f96bb398b2bc9d794de09bab3eba3bea`） | [第六批方案](../../plugin-decoupling-batch-6-plan.md) |
| B6-W1 | 内核窄接口、通用 `onCommit`、自有 `SessionDataRepository`、外部 `hm.plugin.session-data-json` 样本与方法归属起表 | `b222ab46ec3b876d13161d8bdd6d045d1301802e` | [W1 报告](W1.md) · [方法归属清单](../method-ownership.md) |
| B6-W2 | 9 大业务领域仓库与独立启动恢复、跨插件消费者迁移与批量/缓存策略、领域消费者清单 | `4085b136927830a8cb5c083ab90be0cbf7d4a3be` | [W2 报告](W2.md) · [领域消费者清单](../domain-consumers.md) |
| B6-W3 / 最终集成 | 删除宿主/RPC/`_kernel-runtime` 旧总 store、隔离夹具迁入 `tests/support`、构建可达图与 SQL 审计、新候选性能与 GPU 追踪、便携 EXE 与真实 B5 回退 | 已测源码 `e8b08ad099a583da1f1da09d509cf824833be487`；最终分支 HEAD（`codex/b6-w3-kernel` = `codex/b6-integration`） | [W3 报告](W3.md) · [性能证据](evidence/performance-summary.json) |

全部分包严格按 `c36d6beb → W1 (b222ab46) → W2 (4085b136) → W3/integration` 线性祖先关系合入；未合并 `main`，未修改规划基准工作树 `b5_w3_kernel_decoupling` 或第五批历史分支。

---

## 2. B6-A1–A10 最终验收矩阵

| 编号 | 验收要求 | 最终状态 | 最终新候选证据 |
| --- | --- | --- | --- |
| **B6-A1** | 旧 store 所有生产方法和调用方有归属，内核/领域/测试兼容清单无漏项 | **PASS** | [method-ownership.md](../method-ownership.md)（125 成员 / 6 运行时导入 / 53 纯类型引用全部归零）+ [domain-consumers.md](../domain-consumers.md)（剩余 0 处）；`packages/daemon/src/db/sqlite.ts` 与 `sqlite-view.ts` 已删除，`packages/*/src/` 零 `HarnessMateStore*` 导入 |
| **B6-A2** | 默认数据插件自行构造仓库，`ctx.db`/自有连接均不依赖宿主 `getStoreView`；旧 ID/序号/导入/续接兼容 | **PASS** | `hm.plugin.session-data-default` 基于 `ctx.db` 构造 `SessionDataRepository`；`b6-w1-storage-and-session-data.test.ts`、`b1-03-history-import.test.ts`、`b3-w1-session-data-runtime.test.ts` 在根 `pnpm test` 全通过 |
| **B6-A3** | 原子写、幂等、最外层提交后事件、回滚、重载代次与游标追补正确 | **PASS** | `b6-w1-storage-and-session-data.test.ts` + `b6-w2-domain-repositories.test.ts`（含 `stream_key` 切源重建、LIFO 停用前落库再围栏、各域崩溃恢复）在根 `pnpm test` 全通过 |
| **B6-A4** | 审批/运行/账本/交接/Git/编排/搜索/额度等读写和恢复归实际插件，无生产总业务仓库 | **PASS** | 10 大领域仓库全部迁入各自插件 `persistence.ts`/`repository.ts`；`db/approval-queries.ts` 与跨领域 `recoverCrashStateOnStartup` 已删除；`b6-w2-domain-repositories.test.ts` 与全套领域回归通过 |
| **B6-A5** | 隔离与旧 SDK 接口、管理/权限校验、CLI 工作区解析消费真实所选提供者，默认库回落为零 | **PASS** | `b6-w3-kernel-isolation-delivery.test.ts` 验证隔离 SDK `get`/`list`/`fork`/`switch`/`postNotice`、`runtime.spawnCli` 与 `PUT /api/v1/plugins/:id/permissions` 在外部 JSON 工作区生效，默认库停用返回 `E_PLUGIN_DISABLED` / `E_SERVICE_UNAVAILABLE` 且零回落 |
| **B6-A6** | 两工作区分别绑定默认与外部自有存储，完整读取/写入/流式/中断/重载链正确；停默认提供者不影响外部数据 | **PASS（可控驱动实测）** | `b6-w3-kernel-isolation-delivery.test.ts`（使用可控流式驱动 `createStreamingTestAdapter` 覆盖读写、流式、中断、重载、停默认不影响外部、停外部不回落默认）+ 真实 B6 EXE 实测双工作区与停用默认提供者通过 |
| **B6-A7** | 内核可达图无旧 view/store/审批及领域仓库；测试拼装器不进入任一生产包 | **PASS** | `daemon-kernel-metafile.json`（3,009,378 B / 441 inputs / 41 路径规则 0 违规 / 16 内容 SQL 符号规则 0 违规；人工 SQL 全扫仅含 6 张内核表）+ `bundled-plugins-metafile.json`（30 预装包 0 违规，零 `tests/support`） |
| **B6-A8** | 新空组合只建六张内核表，无领域代码/路由/任务；已有库空组合保留业务数据，恢复后继续运行 | **PASS** | `b6-w3-kernel-isolation-delivery.test.ts`（新空组合仅 6 表 + 已有库空组合保留原行 + 恢复 `builtin` 继续运行 + 坏插件激活失败自动回退）+ 真实 B6 EXE `/api/v1/diagnostics/kernel` 实测通过 |
| **B6-A9** | 新候选原九项性能预算通过；正常 GPU 590ms 旧观测的口径/复现结果单列 | **PASS** | [performance-summary.json](evidence/performance-summary.json)：9/9 可比指标全优于 B2 且满足绝对预算（`firstSegmentProxyMs` **54 ms**、`historyReadyMs` **705 ms**、`pageP95` **31 ms**、`exactRuntimeP95` **73 ms**、`maxUpdateGapMs` **109 ms**、`pageLongestTaskMs` **0 ms**、`totalHeapAfter` **19.03 MB**）；正常 GPU `b6-gpu-1` **0 次 ≥250ms 间隔、0 次前端停顿**，并给出旧 B5 590ms/550ms 根因关联追踪 |
| **B6-A10** | 当前最终源码标准检查、EXE 独立运行、B5→B6→真实 B5 数据副本回退及完整交付身份 | **PASS** | `pnpm contracts:check`、`pnpm build`、`pnpm typecheck`、根 `pnpm test`（**111/111 文件、551/551 用例**）、`git diff --check` 全部退出码 `0`；真实 B6 EXE 独立运行与真实 B5→B6→B5 副本读回全部通过（`D:/HarnessMate/b6-tmp/w3/acceptance/exe-acceptance-summary.json`） |

---

## 3. 证据与关键交付物索引

- **源码与分支**：`codex/b6-w3-kernel` = `codex/b6-integration`（已测打包源码 SHA `e8b08ad099a583da1f1da09d509cf824833be487`）。
- **文档与规范同步**：`AGENTS.md`（修订原第五批允许生产内核导入 query-only view 的过渡说明）、`docs/plugin-api/remote-and-kernel.md`、`docs/plugin-decoupling-batch-6-plan.md` 第 12 节进度表、`method-ownership.md`、`domain-consumers.md`。
- **构建证明证据**：
  - `packages/electron/resources/daemon/daemon-kernel-metafile.json`（由 `packages/electron/scripts/stage-bundle.mjs` 生成）
  - `packages/daemon/dist/bundled-plugins-metafile.json`（由 `scripts/build-bundled-plugins.mjs` 生成）
- **性能证据**：
  - 汇总 JSON：[docs/plugin-decoupling-batch-6/reports/evidence/performance-summary.json](evidence/performance-summary.json)
  - 原始运行目录：`D:/HarnessMate/b6-tmp/w3/formal-performance/`（`b6-1`、`b6-2`、`b6-3`、`b6-gpu-1`、`b6-interactions.json`）
- **EXE 与 B5 数据副本回退证据**：
  - B6 便携 EXE：`D:/HarnessMate/b6-tmp/w3/HarnessMate-Desktop-B6-portable.exe`（`85,976,082` bytes，SHA-256 `ff4091091c17464cd9d7e0b26b7a94130840c7238c7d2bb5f561037a34056edf`）
  - B5 回退 EXE：`D:/HarnessMate/b5-tmp/w3/HarnessMate-Desktop-B5-portable.exe`（`85,974,524` bytes，SHA-256 `8023142f1ce686294138c2d78b3f9968c014107cebf54c8c2d0926627f54741a`）
  - 独立运行与 B5→B6→B5 回退摘要：`D:/HarnessMate/b6-tmp/w3/acceptance/exe-acceptance-summary.json`

---

## 4. 退出标准结论与保留未验证边界

- **第六批退出标准判定**：**达成**。现有领域读写与启动恢复已全部归属实际插件并支持替换与停用；内核生产包 `daemon.cjs` 与全部 30 个预装包均经真实 esbuild/metafile 与 SQL/符号内容审计验证无旧总 store/view、无默认领域实现、无测试夹具渗透；真实便携 EXE 在项目目录外可独立运行、空组合仅建 6 张内核表并可恢复，且通过真实 B5→B6→B5 数据副本双向读回验证。
- **明确保留未验证项**：
  1. 真实联网云端 CLI / OAuth / 多账号切换（本批流式与双提供者测试明确使用可控驱动）。
  2. 真实物理手机浏览器 / 跨机局域网 / Tailscale 远程配对。
  3. 进程外副作用（磁盘文件写入、Git refs/worktree/commit、外部网络调用）不宣称随插件停用或组合回退自动撤销。
  4. 代码签名证书、NSIS 安装版构建与 `main` 分支合并（交回规划会话判断）。
