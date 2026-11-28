# 第五批交付核对与第六批接续

日期：2026-11-28。角色：规划与交付核对。本次读取提交、源码、构建清单与已有证据，未重新运行构建、测试、性能回放或 EXE 验收。

## 已核对的交付

- 固定候选为 `091fe3f2f96bb398b2bc9d794de09bab3eba3bea`；远端 `codex/b5-w3-kernel`、`codex/b5-integration` 均指向该候选。
- 完整 W1 `c29d82be92057a56d58bed35de533fca8d2a9f30`、完整 W2 `8561bb569fc94d8708d8d6c21656422623225194` 及共同创建点 `9d40b5e71a8e1b6ad717cdc618982b4b312ef6a5` 均为祖先。
- 实际交付工作树：`D:/AppDataCache/.gemini/antigravity/worktrees/harnessmate_desktop/b5_w3_kernel_decoupling`。
- EXE：`D:/HarnessMate/b5-tmp/w3/HarnessMate-Desktop-B5-portable.exe`，85,974,524 bytes；本次实际计算 SHA-256 为 `8023142f1ce686294138c2d78b3f9968c014107cebf54c8c2d0926627f54741a`，与报告相符。
- 原[集成报告](integration.md)和 [W3 报告](W3.md)记录了根检查、成品和 B5↔B4 副本回退通过。本次没有复跑，不把历史结果改称本次独立执行通过。

## 性能与验证层级

现有 [performance-summary.json](evidence/performance-summary.json) 中正式三次 `--disable-gpu` 样本包含 10,000 历史事件、各 1,500 可见标记、1,500 精确运行匹配、草稿保留和零异常；首段代理为 66/41/53ms，中位数 53ms。汇总脚本确实遍历全部九项 comparableMetrics，现有证据支持关闭 `B4-PERF-01` 及正式预算通过。

默认 GPU 单次样本的 maxUpdateGapMs 为 590ms、driverMaxEmitGapMs 为 420ms、页面最长任务 97ms；该路径单列，不能将正式对比通过扩展成所有模式均无停顿。第六批对新候选作有针对性的同链路检查，不重开第五批整套验收。

真实云端 CLI/OAuth/多账号、物理手机/跨机 LAN/Tailscale 仍未验证。离线身份/WS 与本机 EXE 结果不替代这些证据。

## 内核收尾保留项

第五批产品入口、领域迁移 DDL、动态包加载和空组合运行已有交付；但“领域数据实现全部迁出内核”的结论尚不成立：

1. `packages/daemon/src/server/app.ts:120` 始终构造 HarnessMateStoreView，并将 getStoreView 注入插件运行资源。
2. `db/sqlite-view.ts:499` 包含真实会话 INSERT，`:1632` 起委托审批读写，`:1646` 起包含设备读写，另有导入/运行/账本/交接/检查点/子任务/FTS 实现。无 DDL 不等于没有领域实现。
3. 实际 `daemon-kernel-metafile.json` 包含 sqlite-view.js 和 approval-queries.js；daemon.cjs 也包含 createSession 与 paired_devices 操作。现有零 violations 只表示未命中当时的禁用名单。
4. bundled-entry 通过统一 getStoreView 取得默认实现；部分隔离 RPC/权限/工作区校验还直接读取旧总 store，需连同调用方迁移。

因此保留 B5-A9 所涉及的内核结构收尾和逐域查询所有权，不撤销已经完成的性能/产物结果，也不修改交付方原始报告和证据。具体范围、三任务顺序、事务与回退、完成标准见[第六批详细方案](../../plugin-decoupling-batch-6-plan.md)。

本轮只提交规划文档到独立分支，不修改候选源码、main 或第五批交付分支。
