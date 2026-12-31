# Computer Use 第二轮源码调研：模型、CLI 与执行器的接线

日期：2026-12-29。针对 HarnessMate 的公开基线 `8fa39e89e44717f39250bf5e42c8349ac13f20dd`、本地分支 `feat/computer-use-skydive`。本篇只研究，不改业务代码。以下固定版本为实际读取源码时查询的 HEAD；仅获取公开文本，不运行第三方仓库，不安装依赖、不使用用户凭据、不调用收费模型或触碰真实桌面。用户本机未提交源码本次仍未核对。

## 结论先行

**MCP 是传输入/输出和工具调用的接线方式，并不决定谁负责规划。** 建议将设备 broker、MCP 工具和任务编排三层明确分开；首版采用已有各 CLI 自己规划 + HM 统一执行器，随后可选增加专职 computer-use 执行者。两者不必互斥，不应让插件自行默认另调收费模型。保留设备、授权、动作日志、停止和观察协议的共用底座，绝不为两路各写一套桌面控制。

公开源码已经提供两个方向的实例：NanoSkydive 另起模型 loop；Cua Driver 提供工具，由 Codex SDK/Claude Agent SDK 本身的 loop 执行。第三个 MCP 项目则揭示了“接了 MCP 不等于模型实际收到图像”的常见错误。Skydive 的专有连续视觉输入不能由这些程序的流式文本输出或循环截图证明。

## 1. NanoSkydive：小型独立模型 harness，不是接现有 CLI 的插件

仓库：[TianyuCodings/NanoSkydive](https://github.com/TianyuCodings/NanoSkydive/tree/2b945f06a3acd4b567d4beb5f7590cbd526807ac)，固定提交 `2b945f06a3acd4b567d4beb5f7590cbd526807ac`。读了 `nano.py` 的 CLI、模型接口、解析、决策执行循环、错误及限额代码。

调用路径：用户文本 → `main()` 建立 instruction、decision 两个模型对象 → `Run.run(task)` → `Run.act_on()` → `Run.look()` 调 `env.observe()` → `Model.stream()` → `lines()` → `parse()` → `Run.execute()` → `env.act()` → 新观察/结果核实。

| 证据 | 实际语义 |
|---|---|
| [nano.py:147–182](https://github.com/TianyuCodings/NanoSkydive/blob/2b945f06a3acd4b567d4beb5f7590cbd526807ac/nano.py#L147-L182) | 每次模型请求拼一个文本块和可选 `data:image/jpeg;base64,` 的 `image_url`，发送到独立 OpenAI-compatible `/chat/completions`，`stream: true`。请求中没有视频帧序列、音频或 MCP。环境变量选 API 凭据；不是复用本来在 HarnessMate 对话中的 CLI 登录态。 |
| [nano.py:96–106,198–229](https://github.com/TianyuCodings/NanoSkydive/blob/2b945f06a3acd4b567d4beb5f7590cbd526807ac/nano.py#L96-L106) | HTTP 流是**模型输出文本** deltas；缓冲到换行即发一条命令；token 截断/过滤时去掉未完成行。网络中断抛错、关连接。不是画面持续进入一个原生实时推理会话。 |
| [nano.py:294–304,358–403](https://github.com/TianyuCodings/NanoSkydive/blob/2b945f06a3acd4b567d4beb5f7590cbd526807ac/nano.py#L358-L403) | 每个 look 抓一张图；一次观察可生成多条动作。解析或执行失败就不继续后面的动作，下一 look 带已有动作反馈；单角色模式完成前需额外复看。执行中的下一行并不天然建立在新画面上。 |
| [nano.py:43–84](https://github.com/TianyuCodings/NanoSkydive/blob/2b945f06a3acd4b567d4beb5f7590cbd526807ac/nano.py#L43-L84) | 文字行的宽松命令解析，支持像素/0–1000 归一网格映射，越界拒绝。`parse` 接受列表和一些装饰文字，不是严格 MCP tool-call schema。 |
| [nano.py:307–339,405–455](https://github.com/TianyuCodings/NanoSkydive/blob/2b945f06a3acd4b567d4beb5f7590cbd526807ac/nano.py#L307-L339) | 一次模型调用失败允许重新观察并将失败反馈加入历史，不把已执行动作撤销。模型请求、首 token、结束、token/cost 记录；动作/时间/成本限额仍由本地 loop 管。默认 decision 先操作、instruction 后审查；`--instruct none` 仍有自己的 decision 请求循环。 |
| [nano.py:487–526,535–555](https://github.com/TianyuCodings/NanoSkydive/blob/2b945f06a3acd4b567d4beb5f7590cbd526807ac/nano.py#L487-L526) | 默认最多 40 个动作、120 秒、0.50 美元预算、12 条一次回复、图片最长边 1280。预算依赖上游 usage（遇未知价格仍要记录，不能视为零费）；模型网络阻塞 `timeout=60`，不是硬实时截止。默认单/双模型都自己直调端点。 |

**适合借鉴**：可分开度量 TTFT、耗时、每步动作回执；让下一观察验证上一步状态；利用一次调用内的确定动作链合并往返；纯独立视觉执行者可设置模型与速率。

**不应复制进 HM 的部分**：不额外申请 provider 凭据，不让任意助手文字输出触发系统输入，不执行 token 尚未收齐的动作。Nano 的逐行流式做法能早动，但在多会话/授权撤销/提示注入场景不如原生工具调用的权限和生命周期稳定。HM 首版应在完整 action ID + 完整参数 + 已获许可之后才执行。

## 2. Cua Driver：CLI 直接调用 MCP，以及 SDK 的有类型结果

仓库：[trycua/cua](https://github.com/trycua/cua/tree/b6ba963e225edbff3525157a084c76a0d3cd31a2)，固定提交 `b6ba963e225edbff3525157a084c76a0d3cd31a2`。此处研究的是 **Cua Driver**，不是早期 `cua-agent` 独立规划器，也不是把全部 Cua Spaces 当依赖。下列文件位于 `libs/cua-driver/`。

### 2.1 原生 CLI loop + MCP 的直接源码例证

- [examples/agent-sdks/codex_agent.ts:33–56](https://github.com/trycua/cua/blob/b6ba963e225edbff3525157a084c76a0d3cd31a2/libs/cua-driver/examples/agent-sdks/codex_agent.ts#L33-L56)：创建 `@openai/codex-sdk` 的 Codex 对象，配置真实 stdio `cua-driver mcp`，`startThread()` → `thread.run()`。没有第二次视觉模型 API 调用、没有把 Codex 当模型代理。它是新的 SDK 会话示例，并不证明既有 HM 温会话可以热挂载，后者仍要靠 session MCP 实测。
- [examples/agent-sdks/claude_agent.ts:96–138](https://github.com/trycua/cua/blob/b6ba963e225edbff3525157a084c76a0d3cd31a2/libs/cua-driver/examples/agent-sdks/claude_agent.ts#L96-L138)：Claude Agent SDK 既可连 stdio `cua-driver mcp`，也可连由 `NativeDesktopTools` 封装的本地自定义工具。两路仍由 Claude 原生 loop 规划；示例使用 `strictMcpConfig` 与专用工具 allowlist。不照搬示例宽松审批/仅测试用途配置，HM 使用当前会话独立授权。
- [examples/agent-sdks/native-tools.ts:88–138](https://github.com/trycua/cua/blob/b6ba963e225edbff3525157a084c76a0d3cd31a2/libs/cua-driver/examples/agent-sdks/native-tools.ts#L88-L138)：一次 mutation 不确定是否完成时，输出未知结果提示并新观察；将 SDK 的 `result.images` 映射成 MCP `{type:'image',data:image.dataBase64,mimeType:image.mimeType}`，保留文字。这里 `Promise.race` 只超时客户端等待，不保证底层动作已取消，必须依独立设备层撤销。

以上是明确的可无额外模型循环接法：既有 CLI 的模型就是执行者，桌面工具服务负责操作，不需要再让一个模型理解完成同一任务的屏幕截图。

### 2.2 普通 MCP result、可信身份、批次错误、可选 typed transport

| 实际代码 | 适合 HM 的设计取舍 |
|---|---|
| [core/src/server.rs:819–957](https://github.com/trycua/cua/blob/b6ba963e225edbff3525157a084c76a0d3cd31a2/libs/cua-driver/rust/crates/cua-driver-core/src/server.rs#L819-L957) | 请求先准入和 schema 校验 → 不可信保留字段清洗 → 窗口 ID 规范化 → 工具识别 → 授权 → `invoke_with_transport` → 统一结果边界。stdio/已鉴权 HTTP 入口把自己的可信生命周期会话 ID 传进 dispatch；不把模型写入的 session 字段当可信身份。 |
| [core/src/protocol.rs:254–312](https://github.com/trycua/cua/blob/b6ba963e225edbff3525157a084c76a0d3cd31a2/libs/cua-driver/rust/crates/cua-driver-core/src/protocol.rs#L254-L312) | `Content::Text` 和 `Content::Image` 是原生 MCP content block，图片包含 base64 字节和 PNG/JPEG MIME；`structuredContent` 用于程序化状态；内部丰富执行事实不直接进 MCP JSON。不是视频输入。 |
| [core/src/batch_tools.rs:4–12,45–88](https://github.com/trycua/cua/blob/b6ba963e225edbff3525157a084c76a0d3cd31a2/libs/cua-driver/rust/crates/cua-driver-core/src/batch_tools.rs#L45-L88) + [290–344,395–429](https://github.com/trycua/cua/blob/b6ba963e225edbff3525157a084c76a0d3cd31a2/libs/cua-driver/rust/crates/cua-driver-core/src/batch_tools.rs#L395-L429) | `run_steps` 批次在相同授权范围内复用单步安全链，全部输入先校验、最多64步/60秒预算、首次失败停止，返回步骤数量/失败索引/实际步骤报告。可选终态新观察，即使失败也尽量提供，错误信息放在最前以免客户端截掉。60秒是每步前截止检查，仍不能假设所有平台系统调用可中断。HM 首版保留更小批次，UI 变化必须重新观察，不照搬64步。 |
| [core/src/mcp_result.rs:63–108,118–159,178–189](https://github.com/trycua/cua/blob/b6ba963e225edbff3525157a084c76a0d3cd31a2/libs/cua-driver/rust/crates/cua-driver-core/src/mcp_result.rs#L178-L189) | 对严格 MCP 客户端，同一 `outputSchema` 检验成功和错误结果；若执行可能发生但结果缺失/损坏，输出 `isError:true`、结构化 `execution_state:unknown`，提示先核实。避免将传输/序列化错误当动作未执行。 |
| [sdk/src/remote_mcp.rs:324–391](https://github.com/trycua/cua/blob/b6ba963e225edbff3525157a084c76a0d3cd31a2/libs/cua-driver/rust/crates/cua-driver-sdk/src/remote_mcp.rs#L324-L391) → [565–645](https://github.com/trycua/cua/blob/b6ba963e225edbff3525157a084c76a0d3cd31a2/libs/cua-driver/rust/crates/cua-driver-sdk/src/remote_mcp.rs#L565-L645) | 这是 Cua **专有** typed-envelope remote SDK；先 `initialize` 握手检查扩展版本和取消能力，再 `notifications/initialized`、`cua/driver/v1/open`，关联 connection/generation。`exchange` 带 request_id 与 absolute deadline，拒重/取消；超时或迟到/未知完成时关闭所属连接、清理，避免盲重放。此协议并非每个普通 CLI MCP 客户端都天然支持；适合参考 HM 自己的设备 IPC 与状态机。 |

Cua 的 transport 观察器也不读取原始 screenshot/输入参数内容（[server.rs:88–149](https://github.com/trycua/cua/blob/b6ba963e225edbff3525157a084c76a0d3cd31a2/libs/cua-driver/rust/crates/cua-driver-core/src/server.rs#L88-L149)）；可用于仅记录动作类别、耗时、成功/失败、结果类型、令牌尺度的默认诊断。第2.1节示例并未在本机执行，故只能证明源码存在该接线，不证明各实际模型、CLI 版本、组织策略的视觉效果。

## 3. anaisbetts/mcp-computer-use：更精简的 MCP 服务，但有重要反例

仓库：[anaisbetts/mcp-computer-use](https://github.com/anaisbetts/mcp-computer-use/tree/5f7b4a5f480eb665144d859c2297e85a8d3cd5b9)，固定提交 `5f7b4a5f480eb665144d859c2297e85a8d3cd5b9`。直接读 `src/main.rs` 与 `src/computer_use.rs`。

- [main.rs:81–100,176–215](https://github.com/anaisbetts/mcp-computer-use/blob/5f7b4a5f480eb665144d859c2297e85a8d3cd5b9/src/main.rs#L201-L215)：服务只有共享 Backend 和 rmcp stdio；batch 暴露一个 `computer_use(actions[])`，split 可暴露每个动作；调用方自选模型。没有内部模型 loop。
- [computer_use.rs:155–203,505–529](https://github.com/anaisbetts/mcp-computer-use/blob/5f7b4a5f480eb665144d859c2297e85a8d3cd5b9/src/computer_use.rs#L505-L529)：截图在 `ActionResult.image` 内生成 OpenAI 风格 `input_image`，`image_url` 是 base64 data URL 或本地路径，然后整个 `ComputerUseResponse` **序列化为 Rust String** 返回工具。不能因为字符串里含 `type:input_image` 就认定 MCP 客户端会把它提升为真正视觉输入；标准 text content 未自动转换图片。HM 的原生 `image/jpeg` content 更适合作为各 CLI 共用接口。
- [computer_use.rs:317–353](https://github.com/anaisbetts/mcp-computer-use/blob/5f7b4a5f480eb665144d859c2297e85a8d3cd5b9/src/computer_use.rs#L317-L353)：逐步记录结果，但失败不停止后续动作；批处理中可能出现前一步尚未成功而后续仍提交。不能照搬。
- [computer_use.rs:264–286,422–453](https://github.com/anaisbetts/mcp-computer-use/blob/5f7b4a5f480eb665144d859c2297e85a8d3cd5b9/src/computer_use.rs#L422-L453)：Backend 共享最新截图坐标映射；新截图会改映射，未捕获时坐标直接传给输入控制器。虽考虑缩放，但未在请求里绑定特定观察代次。HM 需要 frameId、targetId、leaseGeneration 并发校验。当前查到的应用级 handler/执行循环也未实现显式的桌面任务级撤销，不能把 rmcp transport 停止等同设备动作撤销。

结论：仅用 MCP 并非完整方案；必须返回模型能利用的图像、验证执行权、保证失败及时收口。这个反例证明后端适配必须做真实工具结果验证，而不是仅看仓库 README 或服务注册成功。

## 4. HarnessMate 的现有接线和真实改造点

HM 基线：`packages/daemon/src` 以下路径为固定提交定位；原生插件 `hm.plugin.computer-use` 与原生 helper 已存在。

| 已有接线 | 源码与缺口 |
|---|---|
| Codex | `harnesses/codex-adapter.ts:692–727`：app-server 注入本地 HTTP MCP，通过进程环境变量传本会话 MCP token。`pluginMcpAvailable` 只表示接线参数，仍需工具发现/真实图片结果能力证据。 |
| Claude | `harnesses/claude-adapter.ts:623–636`：`--mcp-config` HTTP MCP 与 scoped env token。保留原登录/原工具策略，不改变全局配置。 |
| ACP | `harnesses/acp/strict-acp-adapter.ts:1304–1379` 选择 agent 声称的 HTTP 或 stdio bridge，再将 MCP 传入 `session/new`、`session/resume`/`load`。AGY / Gemini / OpenCode / Qwen / Copilot / DeepSeek / Kimi / CodeBuddy / Goose / Kiro 复用这一层。`imageInput` 默认值/`promptCapabilities.image`（526、740–751 行）只是用户输入能力的线索，不能证明观察图片确实入模型。 |
| ZCode | `harnesses/zcode-adapter.ts:575–590` ACP 分支复用，原生 App-Server 目前没有 MCP 实际挂载或 `pluginMcpAvailable`。先检验支持/文字降级，不用自造 API 反代。 |
| 图像及权限 | `plugins/plugin-mcp.ts:523–628` loopback、lease、当前会话驱动，工具结果本身返回 `text` + `image/jpeg`，比把图像 data URL 塞进字符串更好。`core/host-runtime-ports.ts:321–323` 尚未 arm 无其他工具且编排器关闭时可能根本不挂载 MCP；动态调用 `plugin-mcp.ts:613–616` 无 `interactionCurrent` 回调时仅查 lease active。首版应让未授权可发现与已授权可执行独立，并且每次强制绑定真实活动轮次。 |
| 超时与撤销 | `harnesses/plugin-mcp-stdio.ts:34–38` 固定 8秒，而 `interaction/provider.ts:121–135` 单步15秒、复合可60秒；首次审批 `bundled-entries/core.session-model-tools.ts:159–205` 允许120秒，选择窗口又可60秒。结果丢失不代表动作没执行。需要共享 deadline、取消标记与执行回执；device lease 超时不继续输入。`requests-default/index.ts:835–847` 和 `interaction/tools.ts:124–137` 两处 grant 生成需收为一次有当前轮次核验的交易。 |
| 纯文本退化 | `interaction/text-tools.ts:26–95` 已有完全回复 JSON、当前 turn 随机 marker、最多20次后续调用，返回 **仅 text**。对缺图片接收能力的引擎，只开放用户授权内、能从 UIA/OCR 明确定位的语义交互；不要让模型从 base64 猜坐标、也不要使用无归属的全局最新截图。 |
| 现有测试 | `packages/daemon/tests/interaction.test.ts:118–206` synthetic adapter 通过 web-use 测 MCP 或文本退化；不是 Windows 实际 GUI 或真实模型看图验证。 |

### 拟议统一返回及生命周期（不是当前实现）

模型面保持 `hm_computer_use` 兼容，服务层在 MCP 无歧义地返回：`content` 第一项是短文字结论；若有图第二项使用真实 MCP `image` content；状态用 `structuredContent` 的成功/拒绝/unknown union（适配不支持 structuredContent 的客户端仍读到短文字）。字段为 `action_id`、`frame_id`、`target_id`、`capture_time`、`lease_generation`、`execution_state`、`steps_run`、`failed_index`、`requires_fresh_observation`。发给模型的状态可以引用这些不敏感 ID，但身份、权限和限额由宿主/transport 自己注入校验，不能由模型提供可信证明。像素/控件引用必须绑定最新已送达观察或其明确稳定几何代次。MCP notification/HTTP abort 只是请求取消信号；真正停止由设备 broker 撤销授权、释放按键并拒后续队列，不依赖 CLI 是否正常响应。

批次处理保持当前上限12以内；默认逐个确认 frame/目标/授权有效，跨新页面或新弹窗重观察，止于首次失败/未知动作，不把错误后的新 screenshot 当成功。为减少延迟可对同一稳定界面、已有明文目标的输入链打包；先明确每步回执，不能重发整个未知批次。图片默认内存中有界缓冲，不复制原始 base64 到文本/日志/父子代理摘要；真实 CLI 自己是否留存图片要分引擎实测。

### 可获得的性能，不是宣称原生连续视频

在截图型 CLI 中，视频预览可独立于模型，UI 画面刷新不等于模型视觉更新。可由设备 broker 本地持续捕获/差分，仅当观测调用时选择最新允许的图、UIA diff、局部高分辨图；模型实际看到的 frame timestamp 明示于 UI。对每个完成任务分别测：捕获/压缩、MCP 编码/往返、模型首 tool call、用户审批、动作执行及后置验证，不把用户审批延迟混为模型变慢。不能以持续捕获证明 CLI 原生视频 tokens 已支持；只有供应商明确开放且实际验证后再启用流式模式。

## 5. 路线比较：单独微型 harness CLI vs 每个 CLI 内的 MCP

对应用户新问题。这里比较的是**谁决策**，不是把 MCP 与任务编排视作互斥技术。

| 维度 | A：专职 Computer Use 微型 harness，其他 CLI 发布任务 | B：当前 CLI 经 MCP 自己观察/操作 |
|---|---|---|
| 公开源码证据 | NanoSkydive `Run.run`/`Run.act_on` 独立 API 请求与反馈循环，甚至可拆 instruction/decision 两个角色 | Cua Driver 的 Codex/Claude Agent SDK 示例；HM 当前 `hm_computer_use` 已有会话 MCP |
| 模型/凭据 | 需另配明确的官方 API 模型或启动被用户授权的原生 CLI worker。普通 CLI 订阅凭据不能转成微 harness 的模型 API。不同模型可选且切换透明 | 复用选定 CLI、账户、模型、原生 tool loop 和上下文；图片能力取决于实际模型、版本、策略 |
| 任务与上下文 | 父引擎传有限目标、授权范围与必要资料；worker 观察自己目标，返回结构化进度/结果/少量获准证据。父无需消费每帧，但可能丢失代码、对话上下文 | 同一引擎即时结合当前代码、文件、网页/界面语义与用户纠正；不用对话转述，不引入多智能体沟通误差 |
| 成本 | 父至少发一次委托、读一次结果；worker 再消耗视觉模型的每轮输入/输出。可能较低价视觉模型省昂贵主模型视觉 token，亦可能新增账单/队列/两模型并发费用。选模型和预算由用户明示 | 无独立模型账单（仍消耗用户当前 CLI 订阅或 API 配额），截图及后续回合占主会话上下文/额度；大模型用于简单点按可能不划算。不同引擎视觉成本和上下文截断各异 |
| 延迟 | 父委托启动 + worker 建连/规划 + worker 的 k 次观察→动作→反馈 + 完成回传。常驻低延迟专用模型有条件更快，但短任务额外开销通常不值得；Nano 的两个串行角色还会增加规划/审查请求。不能仅凭流式按行动作断定更快 | 既有 warm 会话无 worker 冷启动；k 次调用由同一 CLI 迭代。batch/图像压缩/按需捕获可减少往返；聊天/编码模型推理较慢或有大量历史时，实时感可能差 |
| 控制/安全 | 父的任务委托不转移桌面权限。worker 绑定独立 HM 会话和受限 target，设备层单写租约，暂停/接管只需终止这个 worker 的动作，不停止父编码。双层任务取消需要接入 orchestrator 与 device broker 两层；双方可能分别结束/断线/额度耗尽 | 权限直接绑定当前 HM session/driver/run/turn/target；复用审批。用户中途纠正可暂停来自该 CLI 的动作。`auto`、`shared_write`、MCP discover 都不能默认获得窗口授权 |
| 失败与兼容 | 统一执行性能和图像路径，能帮助无视觉的父引擎；但要维护模型接口、任务路由、状态、计费、循环/取消/重启等额外代码。父无法凭一句“完成”证明 GUI 成功 | 现有代码改造最少、不同 CLI 需要逐版视觉验收；不具图像路径者只能语义退化/拒绝，不能假装看见。 |

延迟计算示例只表示结构：若 N 个有效动作、每次观察及稳定批次平均 b 个动作，k≈ceil(N/b)，直接路线 T≈Σ_k(捕获+序列化+模型推理+工具调用+执行+回读)，专职路线 T≈委托开销+worker 启动+Σ_k(同样各项但换用专职模型)+回传开销。独立 loop 并不会自动消除 k 次模型调用；如果专职模型平均每回合节省足够多、任务很长，才可能超过委托开销。首选用假 UI 和真实模型分别测单步/十步任务 p50/p95、图像 bytes/实际 token、误操作率、unknown 和取消最坏延迟，再做取舍。没有实际模型用量时不填成本美元或声称百分比提速。

**首版推荐 B，后续混合值得但默认关闭 A。** 共享底座如下，避免随后为了 A 重写任何 input/capture：

```
Current CLI (Codex/AGY/Claude/…) ────────────── MCP action tools ─┐
     └──（可选，用户明确选择）CU task request → existing HM orchestrator → designated native vision CLI worker ─┤
     └──（未来，用户明确独立 API 模型/费用）轻量专职 loop ──────────────────────────────────────────────────────┤
                                                    common HM interaction/device broker (single write lease)
                                                    scoped capture / UIA / input / local emergency stop
```

- P1 先把 native MCP 图像和现有 text-tool 限制、deadline、取消、收到真实结果做实；简单任务直接完成，复杂开发可边看 UI 边改代码。CLI 的图像受限时显示已知能力与退化；不自动向另一模型传桌面截图。
- P2 增加可选 task-level 工具（不是拿 screenshot 权限当 API），由用户在 UI 选择专职 CU worker。优先复用现有多 CLI 编排器，调一条受官方接口支持的原生视觉会话，而不是重新实现供应商模型 loop。`submit/status/cancel/result`：异步 task_id、当前状态、执行/验证回执、拒绝/unknown 都有独立终态；父可继续代码任务，不阻塞等待一整个桌面任务。父引擎/模型不能选择其无权指定的用户账号，也不能把预览全屏广播给 worker。设备动作依旧经过相同工具与 broker。
- P3 若用户明确需要固定超低延迟视觉模型、稳定实时授权并愿承担独立费用，再实现有官方 API 的可替换 micro harness（只做该模型的决策/观测 loop）。不要改造、提取或转发 CLI 的 OAuth entitlement，不把 AGY 当裸模型代理。无证据表明它能复刻 Skydive 的专有流式输入；专用模型也需要上述真实图像与状态核验。

授权必须盖住整个任务链：user grant → selected device/target → specific executor session → allowed operations/expiry → per-turn/action. 协调者有 grant 不等于子代理有 grant；允许只读不等于可以点/输入，worktree/shared_write 权限不等于桌面权限。发生暂停、用户抢鼠标、锁屏、执行者模型切换、任务取消、插件禁用、worker 断线或租约过期时，先在设备端停止/清理，再投递给发起者和 worker 两边；已落地动作不可承诺自动撤销，返回真实状态，若不知则 unknown 并重新检查。任务发起者可以收到最小状态，不默认得到其他执行者看到的私密画面。

## 6. 无凭据自制夹具与后续验收

本次实际自写并运行一个 Python 标准库夹具，生成2×2合成 PNG，以 JSON 往返验证接收端识别 MCP `type:image`、MIME + base64 bytes；把完全相同的图编码成字符串内 `input_image` data URL，严格原生 content consumer 不会得到 image block。另一部分用模拟 broker 的 generation、request/action index、deadline、回执表与模拟动作列表验证重复调用不重放、过期/撤销拒绝、无回执为 unknown。

实际输出：

```text
PASS native image preserved byte-exact; nested input_image JSON provides zero native image parts
PASS duplicate request does not repeat action; expired and revoked request rejected; missing receipt unknown
Synthetic fixture only; no real CLI model or desktop tools run.
```

这一夹具只是验证协议表达和设计状态机，**未运行上游第三方实现、未运行 HM 业务代码、未运行真实 CLI，也没有测真实鼠标、Windows、视频流、token 或性能**。不能把这两条模拟 PASS 算成产品已经支持某个引擎。下一阶段的实装验收建议：

1. 协议 synthetic harness：Codex/Claude HTTP、ACP HTTP/stdIO、ZCode native fallback，均验证同一输入工具 schema、工具列表、真实图像块、文本压缩及错误输出。关闭 orchestrator + 未 arm 时仍能发现并正常请求一次授权。
2. 独立真实模型验收（用户允许并具备实际账号/额度后）：用只有随机颜色/字符的合成图片，禁止通过文件路径、OCR、提示字符串泄露答案，检查模型能识别视觉并正确操作本地假表单。按引擎二进制+模型+模式列出：未支持 / 文字UIA / 看图指引 / 授权执行，不按产品名称一次勾全。
3. 安全/生命周期：两会话竞争单个写租约、窗口变形后 stale frame、旧 driver/turn/lease、审批迟到、8 秒 stdio 断开后动作状态、批次首个失败、取消时剩余动作不得执行、重复 action_id 只取原回执、暂停后恢复必须取最新观察。
4. P2 可选专职 worker：父仍可正常编辑，子仅有明确桌面授权；子 quota/断线/超时后的真实结果、父取消后的即时设备停止、回传只出现一次；父与子同时尝试桌面输入应拒绝一个，且父未被授权不得接收子原始截图。
5. 同一套合成任务对比 A/B：分别记录首动作延迟、任务 p50/p95、一回合成功率、异常重试次数、未知状态比例、成功验证率、父/worker 各自用量；若 A 对长任务没有可测收益或会引入不可接受的权责复杂度，不开启额外 loop。

## 7. 实装增补与复测（独立 windfile.skydive，不替换旧插件）

用户决定新建自己的 Skydive 插件后，实现了 `plugins/examples/windfile.skydive/tools.mjs`：七个由公开 `ctx.tools.register` 注册的原子工具与任务接口 `skydive_status`、`skydive_observe`、`skydive_action`、`skydive_guide`、`skydive_delegate`、`skydive_task_status`、`skydive_cancel_task`。真实 MCP 名称会带既有 HM instance hash 前缀，按工具描述发现，而非自建全局命名路由。模型参数不能供应会话 ID、目标授权、lease、能力令牌或自行批准专职 worker；只从可信 handler meta 取得 session/workspace。模型观察结果中二进制截图与描述完全分离；仅保存最后已在该工具响应中发出的 frame ID，所有实际权限和帧几何仍由 broker 复核。失败、无图或后置观察不确定时禁止盲点，重新获取观察。

**实际阻断与最小通用宿主扩展**：现有 `PublicModelTool.handler` 合约仅 string，isolated manager 和通用 MCP 会把对象降格为文本；无论用多少种外部 vision 模型都不能解决这个编码边界。故对所有第三方插件添加非厂商/非 Skydive 特判的 `tools.model.content.v1` 特性：

1. `packages/plugin-api/src/context.ts` 新增 `PublicModelToolContent`、`PublicModelToolContentResult` 和返回值 union，保留旧字符串接口；`rpc.ts` 的通用 handshake features 宣告此扩展。插件用 `ctx.api.has('tools.model.content.v1')` 显式协商，未升级宿主不输出图像块到文本，也不执行需要图像的输入或坐标指引，仅状态/文字指引/可信语义信息可用。
2. `packages/daemon/src/plugin-host/model-tool-result.ts` 对通用 `content` 严格验证形状、纯文本、inline PNG/JPEG MIME 与 canonical base64/文件 magic；合计原图 ≤ 2 MiB、文本 ≤ 64 KiB、最多 8 parts，拒绝路径/外部链接/resource/未知字段等，错误不回显原始字节，提示可能已执行须重观。此边界不是完整图片解码器；格式内容仍可能被实际模型客户端拒绝，因此必须区分成功传输与真实看图。
3. `isolated-manager.ts` → `plugin-capabilities.ts` → `harness-integration.ts` → `core.session-model-tools.ts` → `plugin-mcp.ts` 保留有类型结果模型链；原 string 仍变为原先单 text block，原生图片结果以 MCP `type:image`、`mimeType`、`data` 实际返回，`isError:true` 不误记成成功。普通审批和会话租约继续生效。
4. ACP 既有 `strict-acp-adapter.ts` 的文本 timeline 输出过滤结构化图块原始 bytes，保留短文字；这不是删除实际 MCP 图片或承诺 CLI 供应商零留存。Codex/Claude 原正常结果处理已选文本摘要。`plugin-mcp-stdio.ts` 将 `tools/call` 等待从不具实际余量的固定 8s 调至有界 250s（可覆盖 120s 审批及 tool 执行），发现仍 8s；本地 cancellation 取消等待，不自动重放，超时/断线报“可能已执行，先核实”。用户端/设备端的撤权与当前任务的 CLI 终止是独立安全链，HTTP abort 自身不能保证未操作，CLI 自己也可能另设更短超时。

### 7.1 实际适配状态，不能把工具安装成功算视觉成功

| 实际分支 | 结果 |
|---|---|
| Codex/Claude 原生会话 HTTP MCP | 共用宿主新图片结果通路，原有架构不变；已通过真实 HM HTTP/隔离插件 + 替身引擎测试，实际供应商模型未调用。 |
| AGY、Gemini、Qwen、OpenCode、DeepSeek、Kimi、CodeBuddy、Goose、Kiro、Copilot 等 ACP 引擎 | 共用 ACP HTTP/stdio。已跑真实本地 Node stdio 子进程 + 合成 HTTP 图片响应、8.25 秒延迟、取消；ACP 替身协议回归通过。各实际二进制、模型和策略仍需另做视觉识别验收。不能假定 `promptCapabilities.image` 等同工具图片支持。 |
| ZCode ACP 模式 | 复用 ACP 公共实现；当前未调用真实 ZCode 模型。 |
| **ZCode 原生 App-Server 模式** | `harnesses/zcode-adapter.ts:575–590` 未挂载 session MCP，`pluginMcpAvailable` 无实现；`pluginMcpTransport` 静态字样或 `rpc-router.ts` 的 `supportsModelTools` 只是可能性。`core/session-manager.ts:1854–1864` 实际 live lease 不存在就明确 `unsupported`。该模式不能使用本插件的直接模型工具；不要绕过官方接口。可改选 ACP 模式（仍须实测），或在 Skydive 面板由用户明确授权选择可用的另一原生 CLI 作为专职 worker，原无 MCP 引擎继续其原任务。 |
| 其他仅文字/无模型工具引擎 | 若只缺宿主原生图像结果功能，safe text fallback 可用但不做盲点；若完全没有该会话 MCP 连接，新插件工具不可达，不假装可直连，选已验证 worker。独立插件不新增任意模型 API、不转交账号凭据。 |

### 7.2 云端真实构建/测试证据

- `pnpm contracts:generate`、`pnpm contracts:check`、`pnpm --filter @harnessmate/daemon typecheck` 通过；协议/API/SDK 依赖先行构建。`pnpm --filter @harnessmate/daemon build` 成功，构建及审计 **41 bundled plugin runtime entries + developer-tools**。
- `node --test plugins/examples/windfile.skydive/tests/tools.test.mjs`：5/5，可信会话、防越权、PNG 原生图像与文字回退、跨会话与旧帧拒绝、超限/错误图像、任务请求/状态/取消。图像为自行生成、经 CRC/IDAT 校验的 2×2 PNG，无私有屏幕。
- `packages/daemon/tests/model-tool-result.test.ts`：4/4，旧 string、结构化图片、合法结果、拒绝非允许 MIME/URL/resource/过限/错误形状；**真实 Fastify `/api/v1/plugin-tools`** 的返回图片字节与原图一致；ACP timeline 摘要不含 base64 图像。
- `packages/daemon/tests/plugin-mcp-stdio.test.ts`：2/2，真实 Node stdio 子进程对本地合成 HTTP 服务器的工具调用，之前 8s 超时的情况经过 8.25s 延迟仍可返回原生图块；取消本地等待报未知且只发一个 mutation 请求。
- `packages/daemon/tests/plugin-peer-assembly.test.ts` 定向 `supports trusted-local dev inheritance`：1/1（其余 3 个不在这次范围），通过真实临时隔离插件安装、可信 session meta、审批策略、`host.tool`、会话 MCP 端点闭环，验证 native PNG、旧 text 与 `isError` 回执；升级候选失败日志是该测试预期回滚，不是构建故障。上述三个 daemon 测试文件重跑合计 7/7。本项替身适配器/合成图不代表真实模型看过图。
- 旧 Codex/Claude/ACP 替身适配器以及既有 interaction suite 首跑 18/19。唯一失败是只构建 daemon 未生成旧 `hm.plugin.web-use/ui/module.mjs`（同样 `computer-use` 缺模块）：`plugin-package.ts:69–72` 验证 manifest 的模块文件必须存在，否则不会安装，测试不能进入操作链。**没有改旧插件 manifest 或源码**，在原仓库运行 `pnpm --filter @harnessmate/web exec vite build --config vite.interaction.config.ts --mode web-use`，再运行同命令 `--mode computer-use` 生成原有 UI module，两种模式均构建成功。随后旧 `tests/interaction.test.ts` 4/4 复跑通过，旧三引擎 adapter 套件原先 15/15；共计 19 个既有测试均已通过（首次单项失败经补全构建前置后通过）。

这些证据已跨过真实 HM 工具注册、MCP 传输和本地 ACP 转发入口，但不是实调用户 CLI 账号的视觉成功率，也不是 Skydive 原生连续视频。Windows 真实桌面、不同 CLI 实际模型对图片结果的理解/速度/订阅限制、某些 native App-Server 的能力仍不可在云端替身测试中宣称完成。独立插件本体的设备、界面、专职编排行为由对应实现及独立集成测试提供另外证据。

## 8. 第二轮：连续观察不等于要求所有模型支持视频

当前默认仍是标准图像多模态/MCP，而不是视频模型或另一套付费 API。新一轮工具提供 `observe(sinceFrameId)`、`wait_for_change(frameId,timeoutMs,pollMs)`（1–5 秒 bounded wait）及 action 的原生 post-image，严格按实际交付帧绑定。画面相同时省掉重复原图传输；有变化时返回实际最新完整 PNG/JPEG；若旧帧动作被拒绝，可在同一个 error 中返回新图重规划，不把拒绝冒充执行成功，也无需另发 observe。模型从旧图得到的 frameId 不能在无图交付时用于盲点。超时、撤权、失败与客户端未知回执不会自动重放动作。宿主实际快速采集/变化检测与模型输入频率必须分开统计。

### 8.1 实际模型流区别

| 输入路线 | 能力和限制 |
|---|---|
| Codex app-server / Claude stream-json / ACP MCP | 工具调用与图片结果交替。输出 delta 或模型 reasoning stream 不是独立后台输入新像素。未发现现有公共 HM 驱动可将持续帧流无损插入进行中的同一模型推理；但保留共享最新帧、变化等待、动作后观察，减少回合与旧帧。无需独立模型凭据。 |
| Gemini Live 官方 BidiGenerateContent（可选增强） | 真实双向 WebSocket，`realtimeInput.video` 的 image/jpeg/png bytes 可在生成及工具等待时送入；官方当前上限 **1 FPS**，绝不是 30 FPS 模型视觉。Proactive 视频能力按官方 Live 1/4 Live 异步触发；不同 modality 顺序不保证，模型收到哪帧不等于本地已送帧。本地握手/送帧证据也不是服务端已处理图像。 |
| OpenAI Realtime public image input | 离散 `conversation.item.create` image 输入，不能把它叫做与 Skydive 私有流同一种连续视频；不使用任何私有内部端点或 CLI OAuth。 |

官方公开资料（本轮核对）：[Gemini Live WebSocket](https://aistudio.google.com/docs/live-api/get-started-websocket#authentication)、[Live API message schema](https://aistudio.google.com/api-reference/live#BidiGenerateContentRealtimeInput)、[视频帧限制](https://aistudio.google.com/docs/live-api/capabilities#send-video)、[Proactive video](https://aistudio.google.com/docs/live-api/capabilities#proactive-video)、[ProactivityConfig](https://aistudio.google.com/api-reference/live#ProactivityConfig)。独立官方 API 可选并可能产生独立费用，未调用用户账户、未消耗实际模型额度。供应商可变能力需以实际官方模型 handshake 为准。

`live-transport.mjs` 实装官方固定域、显式模型 allowlist、当次用户提供的 key（不持久化）；AUDIO 输出模态与文字 transcription，丢弃音频、不接通麦克风/播放；blocking function declaration，完整 toolCall 才传 broker，工具 id 去重、cancel 阻断已取消响应。发送帧受 1fps 及 socket backlog 约束，跳过晚帧而不是排队发送过期画面，断线关闭、不自动恢复授权。不发送屏幕给未经选中的模型。通用 `ctx.net.openWebSocket(...,{workspaceId,sessionId,maxDurationMs})` 使用宿主所有权检查、WSS/TLS 默认端口、无 redirect/userinfo、明确 workspace `net:<domain>` + `session:read` grant，关闭后失效，跨实例拒绝，队列 bounded，用户撤权每次收发重检及 1s 检查、run unload cleanup；网络错误不含 URL/key/帧。真实 provider 模型识别/延迟/成功率仍待用户许可后的独立验收。

### 8.2 通用的真实证据而不是按品牌猜能力

`sessions.model-tools.evidence.v1` 将相应插件实例的 verified descriptor、当前 live handle/lease、工具发现、原生图像响应已准备的时间分开暴露。状态 none/unsupported/next_turn/configured/connected/unknown；transport http/stdio/unknown/none；imageResult unavailable/not_observed/host_response_prepared。只记该实例工具名字及时间，不记原图、token 或结果。始终 `modelImageUnderstanding: unverified`：模型附件支持、MCP 发现及宿主准备图片都不证明其确实看懂。原生 ZCode app-server 没有 MCP 时就是不能直连，可选择受支持引擎专职执行；同样不要求无视觉用户 CLI 强行承担像素操作。会话/轮次或插件授权在异步审批/执行中途发生改变时，原图结果必须被扣留。

本轮实测（合成图+本地协议服务，不调用真实推理）：
- 真实安装的云端 Codex 0.172.0-alpha.2 二进制，在隔离空 HOME/CODEX_HOME 初始化 app-server、执行 MCP 工具目录发现，合成工具出现在返回中；没有 thread/start、turn/start、login、用户凭据、模型请求。隔离目录已删除。
- `model-tool-transport-fixtures.test.ts` 6/6：HarnessMate 实际 Codex/Claude/ACP adapter 启动自写协议 CLI 夹具，从真正注入的 HTTP/stdio config 请求 native MCP 图片，Codex HTTP、Claude HTTP、ACP HTTP、ACP stdio 均字节一致；后两者只是 ACP 标准路线，非实际厂商模型验证。ACP 工具挂载拒绝后真实 fallback 不虚报、ZCode native 显式无 MCP。
- `model-tool-result.test.ts` 5/5，包括处理中的工具被撤销 lease 后原图和 image evidence 都不得返回；失联不证明动作未发生。
- `scoped-websocket.test.ts` 4/4：Node WebSocket 本地服务器、严格的 live setup/帧/tools/results/cancel wire，实际 frame 2 在 tool call pending 期间能够写入，再返回 tool result；1fps 限速及丢弃音频；授权拒绝/跨实例/撤销已排队内容/run unload。仅本地真实 wire，不是真实供应商服务/推理性能。
- 新版 `tests/tools.test.mjs` 7/7，unchanged observation 无伪造图、stale replan 仍拒绝动作且返回新原生图片等回归。

真实 Windows 物理屏幕、多数实际模型视觉理解和端到端推理性能未通过上述协议夹具确认；必须分别标明数据来源。默认 MCP 可以不启用 Live、不充值 API、不要求视频分析模型。

本轮最终共享源码构建复测：`contracts:generate/check`、SDK 和 daemon build（41 bundled entries + developer-tools）通过。使用原 Vite 配置分别重新生成旧 web-use/computer-use 模块，未改其源文件。8 个 daemon suite 合计 **36/36**（其中旧三引擎 15 项、旧 interaction 4 项）；新插件 tools **7/7**。已安装隔离插件的真实 MCP 接口另做 **1/1** 定向集成，检查审批策略、实际发现的本实例五个工具、原生图像响应准备时间、`modelImageUnderstanding:unverified`、拒绝结果、候选升级回滚、空 composition 恢复；首次与其他测试并行超过原来 25 秒时限，扩大该包含新增往返的全生命周期测试时限至 60 秒后复跑 22.85 秒通过。这里共 44 项通过，不包含未执行的另外 3 个 peer-assembly 测试，也不把替身模型计算为真实推理。主插件原生桌面动作/Live 完整安装路径的测试由插件主实现者另行记录。

## 9. 第三轮：普通 CLI 图像路线的真实协议成本及小优化（不要求 Live）

### 9.1 复核两个保留版源码，定位真正的回合瓶颈

直接从两个未改动的 complete ZIP 中读取实际源文件和新增宿主文件的 source patch，而不是根据版本号猜测。1.0.0：`windfile.skydive/broker.mjs:224–231` 的 every observe 返回完整新图，`:250–258` 的 stale preflight 只拒绝、须另行 observe，`tools.mjs:120–149` 的原生 image 只处理 ok=true 且每次 observation 都消耗原 ID；无 changed wait。1.1.0：`broker.mjs:321` 的 stream-aware capture，`:398–414` 的实际 unchanged proof、bounded wait，`:508` 的 stale 拒绝携真实 replan frame；`tools.mjs:125` 的已交付 baseline、`:181` 新 wait 工具，避免这些额外传输/模型回合。两版仍有授权后的单次模型工具调用、同一会话原生图片回包，不是假装模型在后台接收视频。

普通路线实际串行链：CLI MCP HTTP 或 ACP stdio→HTTP→`plugin-mcp.ts`→`core.session-model-tools.ts` request broker→`PluginCapabilities.executeAuthorizedTool`→`isolated-manager.ts:1005–1024` 的 `host.tool` NDJSON→插件 tool→desktop broker→隔离响应→宿主 normalize→最终 MCP encode→模型端。宿主审批/权限核查绑定会话、工作区、实际 turn、插件 digest/run；每工具仍检查策略与真实状态，拒绝/撤权/迟到审批保持安全。人在回路时审批可能主导时延，供应商模型推理通常是另外一项独立的大成本；不存在从本地 IPC 微基准推出整轮模型速度的公式。未经授权不得删审批、盲批多步坐标动作、伪报 tool execution、放宽原图 preflight。已有 ACP stdio 桥复用 HTTP，超时不自动重放。

发现三处正常视觉结果均做全幅 Base64 decode + re-encode 以证 canonical（插件、隔离宿主、最终 MCP encoder）。其实运输契约只检查 MIME/字节 magic/长度/合法字符/规范 pad。新实现：`packages/daemon/src/plugin-host/base64-image.ts` 的 canonical arithmetic 长度，逐字符合法 alphabet 扫描、末位未用 pad bits 必须全零、原限额（原图合计2MiB/文本64KiB/parts≤8）恒在，仅解最多12个 Base64 字符校验 PNG 8字节 header；JPEG 3字节 magic 用其精确4字符。插件 `tools.mjs` 同等实现。两个宿主防线仍分别独立检查，不缓存不信任的结果、不改原电脑操作插件、不解码/压缩图片质量、不把 header 核验叫完整 codec 解码。Host 仍返回同一原生图像字节，消除整幅 decode/re-encode 的临时分配。

可选 `skydive_action.reuseUnchanged:true` 在真实 post-input 新鲜观测与**该模型先前实际交付图**的全部像素、几何、目标一致时，返回同 frameId、verifiedAt 和匹配的 applied receipt；只在实际证明成立后恢复旧已交付 ID。默认、省略/false 仍发完整真图。工具严格要求 matching actionId/frameId、applied、非 duplicate、有新验证时间、无竞争的新观察，不恢复 unknown/rejected/失效结果，保留实际 receipt；不会因旧画面相似直接略过动作前验证。新 `settleMs?:0..400` 和 `wait_for_change.stableMs?:0..800` 是有界等待真实新样本的本地选项，不强制普通模型具备视频输入，不制造额外模型。动作默认可返回真实首个变化 `changed_unsettled`，不能当业务完成；用户/模型需要稳态时才选择等待。极大附加 metadata 的 48KiB 缩减响应也必须保留 receipt、frameId/verifiedAt、settling/timedOut/unchanged 等关键证据，避免模型因遗漏的回执重复执行。

### 9.2 可复现实测：仅协议传输，不冒充完整 GUI 或模型推理

新增 `scripts/skydive-cli-payload-bench.mjs`。无 npm 安装、仅 Node v24.24.0/Python 标准库，输入两份已保存的 complete ZIP：

```sh
node scripts/skydive-cli-payload-bench.mjs <HarnessMate-Skydive-1.0.0-complete.zip> <HarnessMate-Skydive-1.1.0-complete.zip>
node --test plugins/examples/windfile.skydive/tests/tools.test.mjs
```

脚本加载归档原始 tools.mjs 与 source patch 中真实 host result normalizer（只用本地 error 类代替 SDK import；新宿主 helper 直接运行 TS），生成带合法 IHDR/IDAT/IEND、CRC、自造像素的真 PNG（49,363 B、1,441,103 B），实际启动 isolated-style Node 子进程 NDJSON 与 localhost JSON-RPC HTTP 服务器和 fetch 客户端；逐包验证原生 image data 字节完全一致，记传输 bytes、p50/p95、双重 validator CPU。broker 为可控的已验证静态画面夹具，不是 GUI/原 daemon/审批/供应商模型测试；不同版本实际源代码不改动。临时目录自动移除。基准摘录（第二次运行，10个调用一组；高熵大图刻意接近限额，非普通桌面图的平均大小）：

| 1,441,103 B 真 PNG | 1.0.0 | 1.1.0 | 当前优化 |
|---|---:|---:|---:|
| 全图每次返回，10 次 HTTP JSON 响应 bytes | 19,220,012 | 19,220,862 | 19,220,862 |
| 全图每次返回，本地 p50 / p95 ms | 147.40 / 183.63 | 128.07 / 257.14 | 121.87 / 310.54 |
| 两次宿主 validation 的 CPU ms（每图） | 61.72 | 60.09 | 37.59 |
| 已知不变画面，10 次 HTTP JSON 响应 bytes | 19,220,020 | 4,630 | 4,630 |
| 已知不变画面，本地 p50 / p95 ms | 120.18 / 181.35 | 3.41 / 22.69 | 5.01 / 9.42 |
| 已执行且画面不变，10 次 HTTP JSON 响应 bytes | 19,220,880 | 19,221,730 | 6,400（明确 opt-in） |
| 已执行且画面不变，本地 p50 / p95 ms | 110.61 / 206.43 | 98.12 / 274.16 | 2.52 / 19.47 |

第一轮也测到同大图的 host 双验证 CPU 45.07→32.39 ms；第二轮 60.09→37.59 ms（约 28–37% 仅 validator CPU 减少）；小图 1.1→当前 0.99→0.90ms，整条 fresh p50 11.09→11.75ms，**不宣称小图提速或尾延迟改善**。新旧 full image 响应字节一致（同版本工具 text 字段一致），当前 CPU/分配节约是确定原理，云端墙钟时间受调度影响。重复图像已经在1.1去传输，当前 opt-in action delta 消除的是**已执行但实时画面确实不变**时重复的大图，十次静止动作的基准图像从10个变成0个；不等于任何真实任务都有十次不变动作，也不能推算实际供应商图片 token/账单。

等价验证 **5800 个案例通过**（所有末位 pad 字符、PNG/JPEG magic、长度/合计限额预算、错误字符/空格/换行/截断/Unicode，与旧完整 decode/re-encode 及工作树实际工具 handler 交叉比对）。13/13 plugin tools 回归通过：原会话权限与禁止盲点、不变等待、错误 replan、action delta opt-in/默认全图、匹配 receipt/防重放、并发新观察、超大 metadata 不丢 receipt、stableMs 和 settleMs 参数严格拒绝越界/非法值。以上为本轮已完成的独立 protocol 测试；真实 GUI、原生流采集、实际 installed HarnessMate 路线及图像模型推理速度须由各自验收另行报告。未修改两个旧 ZIP 或原 Computer Use 插件，未登录、未付费、未外发私有画面。

共享依赖就绪后另跑真实 daemon `pnpm --filter @harnessmate/daemon exec vitest run tests/model-tool-result.test.ts --maxWorkers=1`，**6/6**：实际 HTTP native image、坏内容拒绝、撤权扣留、旧文本兼容及两张 1MiB 图恰好达 aggregate 2MiB、再加一图拒绝、非零未使用 padding bits 拒绝。新工具的已交付帧验证时间不允许回退；opt-in 动作 delta 还必须严格晚于先前已交付观察，真实物理 preflight/后置核验继续由 broker 执行。13/13 最终工具回归再通过。
