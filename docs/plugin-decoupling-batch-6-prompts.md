# HarnessMate 第六批：唯一一套三个任务启动提示词

对应[第六批详细方案](plugin-decoupling-batch-6-plan.md)。每个编号只有一份正式提示词，按顺序交给三个独立会话；本文件不另派共同基线或集成协调任务。

## 工作树基准和正式顺序

| 项目 | 固定值 |
| --- | --- |
| 实际基准工作树名字 | **`b5_w3_kernel_decoupling`** |
| 实际完整路径 | `D:/AppDataCache/.gemini/antigravity/worktrees/harnessmate_desktop/b5_w3_kernel_decoupling` |
| 规划分支 | `codex/b6-plan` |
| 三个新工作树共同创建 SHA | **`c36d6bebeb855348a03b91e9f2e244f8f9d09581`** |
| 上述提交中的业务源码 | 第五批完整候选 `091fe3f2f96bb398b2bc9d794de09bab3eba3bea`；其后仅增加规划/交接文档 |
| 不使用的起点 | 脏 main，旧 `3b20`/`8ef6`，`fix_b3_a8_performance` 的旧源码，以及未来移动的最新分支 HEAD |

| 顺序 | 新开发分支 | 正式开工条件 |
| --- | --- | --- |
| 1：B6-W1 | `codex/b6-w1-data` | 从共同创建 SHA 开始 |
| 2：B6-W2 | `codex/b6-w2-domains` | 合入 W1 完整固定交付 SHA |
| 3：B6-W3 | `codex/b6-w3-kernel` | 合入 W2 完整固定交付 SHA，核对其中包含完整 W1 |

可以提前从共同 SHA 建好三个独立工作树并阅读准备，正式开发串行。W1 初始契约/适配提交不是 W1 完整交付。下游开工时核对实际分支与报告，再记录完整前置 SHA，不提前编造。

本文件的提交只补充提示词和文档链接，不改变固定共同创建点。本规划没有创建三个开发工作树、启动开发或合并 main。

## B6-W1：内核存储边界与会话数据仓库

```text
你负责 HarnessMate 第六批 B6-W1，独立完成内核存储边界和会话数据仓库迁移。请实际开发、验证、提交并推送，不停留在建议；不额外派 worker 或共同基线任务。

【固定起点】
实际基准工作树名字：b5_w3_kernel_decoupling。
完整路径：D:/AppDataCache/.gemini/antigravity/worktrees/harnessmate_desktop/b5_w3_kernel_decoupling。
规划分支：codex/b6-plan。共同创建 SHA：c36d6bebeb855348a03b91e9f2e244f8f9d09581。
从此 SHA 建立自己的独立工作树，分支 codex/b6-w1-data；核对包含 B5 候选 091fe3f2f96bb398b2bc9d794de09bab3eba3bea。不要在基准、脏 main 或旧 3b20/8ef6/fix_b3_a8_performance 中开发，不以最新移动 HEAD 替代固定起点。

【先读与目标】
阅读适用 AGENTS.md、docs/plugin-decoupling-batch-6-plan.md 全文，重点第 3–6、9–12 节，以及 docs/plugin-decoupling-batch-5/reports/coordinator-handoff.md。
目标是领域读写和恢复随插件拥有；共享数据库连接可以保留，宿主总业务 store 必须最终退出。预装/外部平级，沿用现有装配、信任、生命周期和公开 SDK，不新增权限墙、官方白名单、实例上限或新数据框架。

【必须完成】
1. 建立并维护 docs/plugin-decoupling-batch-6/method-ownership.md，逐项列旧 sqlite-view/sqlite/approval-queries 的方法、字段、辅助映射和生产调用方，注明最终所有者、事务组、过渡适配与删除责任人。区分实际运行时导入和纯类型引用。
2. 将权限、KV、绑定、资源归属等内核消费者改用 KernelDatabase 已有能力或窄结构接口，解除对 HarnessMateStore 类型/对象的要求；不能为迁移再复制一套内核 SQL。
3. 在默认会话数据插件内实现自有仓库，迁入工作区、会话、事件、块、导入/去重/收据、续接绑定、提交变更日志，以及既有 session.data 契约拥有的运行/幂等记录。构造使用公开 ctx.db 或插件自身连接，不依赖宿主 getStoreView；同一事实不双写。
4. 保持 session.data.v1、hm.session-data.v1 的现有语义和旧数据身份，复用 runImmediate/runRead/runMigration 等已有能力。明确仓库内部同步操作与跨插件异步服务边界，不跨 IPC 传数据库句柄、函数或长期事务。
5. 保留原子写集、序号、收据幂等与资源归属一致性。提交事件只在最外层事务成功后发布；回滚无提前通知，监听错误不破坏已提交数据，停用后的旧代次不能发布。若缺提交钩子，只补最小公开通用原语，会话游标和变更流由数据插件拥有。
6. 跑通真实历史读取、新建/发送的数据提交、导入、游标分页/追补、停用/重载和恢复。提供可运行的窄客户端/接口，供 W2/W3 接线。过渡旧 facade 只能代理且须登记清除人，不保留第二套 SQL；W1 完成不等于最终内核已纯化。
7. 提供外部数据样本，使用独立数据库/JSON 等自身存储，两个工作区分别绑定默认和外部提供者。证明来源选择、默认提供者停用不影响外部数据，以及缺服务不回落默认库；不能外层套壳仍调用旧 view。

【验证与边界】
针对事件/块/收据/归属原子性、嵌套提交/回滚、幂等、迟到代次、游标身份和多提供者做有意义的验证；不为搬移方法写镜像测试。运行受影响测试、适用契约生成/检查、类型和构建检查，不重跑第五批整套验收，不重写 UI/远程/审批产品。
所有临时文件、缓存和测试数据只放 D 盘，建议 D:/HarnessMate/b6-tmp/w1。用户原库和既有脏工作树不动。真实 CLI 未跑不得用可控驱动结果冒充。

【完整交付】
更新 SDK、开发指南、适用 AGENTS.md 和第六批进度；写 docs/plugin-decoupling-batch-6/reports/W1.md，包含方法清单、事务/提交语义、公共调用示例、外部样本、真实检查结果和交给 W2/W3 的过渡清单。
提交推送 codex/b6-w1-data，不合并 main、不强推。最终交出完整固定 SHA 和 W2 可合入状态；初始契约提交不算完整交付。W1 不负责 W2/W3 和最终 EXE。
```

## B6-W2：其余领域仓库与跨插件消费者

```text
你负责 HarnessMate 第六批 B6-W2，独立完成其余领域仓库、启动恢复和跨插件消费者迁移。请实际开发、验证、提交推送，不额外派 worker 或共同基线任务。

【固定起点与前置】
实际基准工作树名字：b5_w3_kernel_decoupling。
完整路径：D:/AppDataCache/.gemini/antigravity/worktrees/harnessmate_desktop/b5_w3_kernel_decoupling。
规划分支：codex/b6-plan。共同创建 SHA：c36d6bebeb855348a03b91e9f2e244f8f9d09581。
从此 SHA 建自己的独立工作树，分支 codex/b6-w2-domains，不修改基准、脏 main 或第五批交付分支。
正式开发前，从 codex/b6-w1-data 或 origin 同名分支及 W1 报告核对完整交付，锁定实际完整 SHA，记录并完整合入，核对祖先关系。W1 初始契约提交不是完整交付。前置未完成时只阅读准备，不猜接口、不重做 W1、不通过合并 main 传代码。

【先读与目标】
阅读适用 AGENTS.md、docs/plugin-decoupling-batch-6-plan.md 全文，重点第 4–5、7、9–12 节，以及 W1 报告和 method-ownership.md。
沿用 W1 的真实数据接口、仓库边界和提交语义。每个领域拥有自己的 SQL/映射/恢复，不建立另一个总 store 插件或全领域 RepositoryManager。预装和外部平级，不扩大权限审批范围。

【必须完成】
1. 将 approval-queries/ApprovalRepository 及审批、注解、结算/过期、启动恢复的数据操作归 requests-default 仓库。保持 pending/终态、迟到回复、秘密输入和执行回执规则，不重设计审批产品。
2. 迁移运行命令收据/outbox、账本、交接、Git 检查点、编排子任务的数据操作与恢复；每个所有者只恢复自己的状态。删除总 store 跨领域 recoverCrashStateOnStartup 实现，保持依赖协调、幂等和未知投递状态；数据契约已拥有的事实仍由数据提供者写入，避免双写。
3. FTS、分词/高亮、索引水位及补建任务归搜索插件，通过数据快照和提交变更流建投影。停用期间可追补，切来源时验证游标身份，不以扫描默认库为必需路径。
4. 额度/故障转移、终端、收件箱、上下文、会话浏览器和 AGY 等改为消费公开数据能力或自身领域仓库。使用批量、缓存或订阅控制成本，不把一次查询拆成数千次 RPC，不要求外部数据源提供默认 SQLite 表。
5. 保留远程插件已有 RemoteDeviceRepository 和 AGY 自有 native persistence，移除其对旧总 store 的残余依赖，删除无人使用的重复设备读写；不重做远程协议。
6. 修改相应 bundled-entry 的构造与依赖，退出统一 getStoreView。旧业务协议由普通 legacy-compat 插件调用公开领域服务；交给 W3 的宿主/RPC 接线必须有可用接口，不能交一个改名后的总 store。
7. 持续更新 method-ownership.md，补 docs/plugin-decoupling-batch-6/domain-consumers.md。方法实现、生产调用方与恢复入口均迁完才关闭该项；无调用旧实现删除，测试兼容拼装与生产入口隔离。

【验证与边界】
验证审批过期/重启终态、outbox 幂等与恢复、账本版本、交接状态、检查点/子任务取消恢复、搜索停用后追补及多数据源。保持原有同库事务和失败语义；跨进程/跨库不能伪装成单个 SQLite 事务。
运行受影响测试和适用契约/类型/构建检查，不重跑第五批整套验收，不重复 W1 基础工作。所有临时文件/缓存/运行数据只放 D 盘，建议 D:/HarnessMate/b6-tmp/w2，不碰用户原库。可控驱动、协议回放、真实 CLI 分别记录。

【完整交付】
更新 SDK、开发文档、适用 AGENTS.md 和进度，写 docs/plugin-decoupling-batch-6/reports/W2.md：完整 W1 SHA、逐域仓库及消费者、事务/恢复结果、旧 API 删除清单、性能风险、检查结果和 W3 接缝。
提交推送 codex/b6-w2-domains，历史包含完整 W1；不合并 main、不强推。最终给完整固定 W2 SHA 和 W3 可合入状态，不以某个中间检查点代替交付。W2 不负责最终 EXE。
```

## B6-W3：宿主/RPC 清理、构建证明与最终交付

```text
你负责 HarnessMate 第六批 B6-W3，独立完成宿主/RPC 残留清理、内核构建证明、新候选性能与最终 EXE 交付。请实际开发至完成，不额外派 worker。

【固定起点与前置】
实际基准工作树名字：b5_w3_kernel_decoupling。
完整路径：D:/AppDataCache/.gemini/antigravity/worktrees/harnessmate_desktop/b5_w3_kernel_decoupling。
规划分支：codex/b6-plan。共同创建 SHA：c36d6bebeb855348a03b91e9f2e244f8f9d09581。
从此 SHA 建自己的独立工作树，分支 codex/b6-w3-kernel。正式开发前，从 codex/b6-w2-domains 或 origin 同名分支及报告锁定 W2 完整固定 SHA，完整合入并核对包含完整 W1；记录两者 SHA。前置未完成只阅读准备，不重做 W1/W2，不修改基准、脏 main、第五批交付分支，不通过 main 传代码。

【先读与目标】
阅读适用 AGENTS.md、docs/plugin-decoupling-batch-6-plan.md 全文，重点第 3、5、8–12 节；阅读 W1/W2 报告、method-ownership.md、domain-consumers.md 和第五批 coordinator-handoff.md。
最终内核只保留通用资源与内核数据；现有领域读写/恢复归插件，预装和外部平级。不能以无 DDL、0 活跃实例或未命中旧禁用名单冒充无业务代码，不新增权限墙或默认数据回落。

【必须完成】
1. 从 app.ts 删除 HarnessMateStoreView 构造和 getStoreView 注入。PluginManager、权限、隔离管理/RPC 的内核存储改用窄内核接口，资源身份及工作区/会话上下文由归属和公开服务解析；保持既有校验，不靠删除验证解决解耦。
2. 将旧 SDK/隔离 RPC 的 sessions/workspaces/items/fork/switch 等业务操作统一委托所选插件，保持 DTO/错误兼容，缺服务明确不可用。删除 rpc-router 直接创建会话、复制账本、修改驱动绑定、追加领域事件及读取默认业务表的回落。
3. 通用 CLI 启动器消费解析后的目录/上下文；模型工具的通用注册/租约留内核，会话/驱动/审批编排归已有插件。删除宿主必需构造中的领域读写依赖，调用批量化以免流式性能退化。
4. 清掉 _kernel-runtime 的 getStoreView/getStoreViewFromKernelDb/cache 和生产兼容回落。DaemonInstance.store 若仅为测试服务，迁入显式插件测试夹具；不能在生产动态构造旧总 store。旧 sqlite.ts/sqlite-view.ts 拼装如仍需测试兼容，放 tests/support，禁止进入内核或任一生产插件包；窄领域类型归各自契约。
5. 完成真实 esbuild/metafile 可达图和最终代码核对，覆盖旧 store/view、approval-queries、领域仓库与测试夹具，并识别改名绕过。允许通用 SQL 执行及内核表操作。默认业务包可以随 EXE 分发，空组合不能导入执行；0 loaded instances 不能替代静态证明。
6. 完成 B6-A1–A10：新空组合仅六张内核表/无领域实现与任务；旧库空组合保留数据；恢复默认、坏插件回退、两个工作区独立数据提供者、默认提供者停用不影响外部、旧 SDK 的来源选择与流式/中断/重载都验证。关闭方法和消费者清单，不能把总 store 换名留到下一批。

【性能与标准检查】
B4-PERF-01 已由 B5 正式证据关闭，本批测最终 B6 新候选，复用旧对照，不重跑第五批整套验收。
沿方案同一 fixture（10k 历史、60 秒、25 批/秒、2 后台会话与草稿）同机正式测至少三次 --disable-gpu。原九项可比指标全部判定：首段中位数≤158.4ms、页面 P95≤100ms、精确运行 P95≤200ms、连续输入无>500ms可见停顿、历史中位数≤1290.3ms、原预 GC 总堆中位数≤24,133,564 bytes，其余对 B2 回归≤10%；透明列 B6 对 B5 差异，不另加未经约定的新门槛。
正常 GPU 针对旧单次 590ms 更新间隔关联驱动发送、运行接收、页面收到和可见时间作追踪，输入中断与前端处理分别报告；持续输入下的前端>500ms停顿应修复，不靠一句“驱动抖动”免除判断。
在最终新源码执行 pnpm contracts:check、pnpm build、pnpm typecheck、根 pnpm test、git diff --check，记录实际退出码及失败后的修复复跑。后续只改报告时注明与测试/打包源码的关系，改业务必须补相应检查。同步 SDK、开发指南、进度和适用 AGENTS.md，修订允许生产内核导入旧 query-only view 的过渡说明。

【打包、回退与交付】
打 Windows x64 便携 EXE，在项目外 D 盘独立运行。用真实 B5 EXE 建种子副本，B6 打开并新增受影响的会话/事件/块/绑定、审批或账本、交接或检查点记录，再由真实 B5 EXE 读回，核对原数据和新写入。回退包：D:/HarnessMate/b5-tmp/w3/HarnessMate-Desktop-B5-portable.exe。不得在用户原库验收，外部磁盘/Git/网络副作用不宣称随停用自动撤销。
所有临时文件、缓存、运行与证据只在 D 盘，建议 D:/HarnessMate/b6-tmp/w3。写 docs/plugin-decoupling-batch-6/reports/W3.md 与 integration.md，附完整前置 SHA、方法/消费者归零状态、构建图、性能逐项结果、检查日志、EXE 路径/大小/摘要、数据回退和未验证边界。真实云端 CLI/OAuth/多账号/物理手机未跑就保留未验证。
提交推送 codex/b6-w3-kernel 与同一完整候选 codex/b6-integration；已有分支先核对历史，不强推、不合并 main。最终交出完整候选 SHA、EXE、两份报告及明确完成/未完成项，交回规划会话判断。
```
