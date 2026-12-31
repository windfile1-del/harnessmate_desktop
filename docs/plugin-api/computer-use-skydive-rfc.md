# HarnessMate Computer Use 插件 · 技术方案 RFC 02（深度源码调研修订）

2026-12-29 · 两轮源码调研（同四位原生 GPT-6.2 Astra Ultra）
目标：让 HarnessMate 中选定的 CLI 引擎像 Skydive 一样，看见桌面、与用户同步协作并完成操作。首版文本输入；不改现有 CLI 的认证、模型路由或规划循环。
状态：用户改为云端开展。已从公开 main 拉取固定提交 8fa39e89e44717f39250bf5e42c8349ac13f20dd 并建立本地开发分支 feat/computer-use-skydive。四位子代理第二轮固定提交深入核对八个开源项目，另对照实际云端 HarnessMate 源码。当前 Windows 未提交源码与公开提交差异未知；未在 Windows 运行插件，未推送。

## 0. 第二轮源码调研后的核心决策

**不二选一：唯一设备执行后端 + 原模型直连 MCP + 可选专职 Computer Operator。** 在同一授权、状态机、观察与动作协议上容纳两种上层执行者。第一步完善现有 direct MCP，再复用已有多 CLI 编排器让一个用户选定的原生视觉 CLI worker 持有桌面任务。由用户选择直接/专职；自动模式仅在其已授权模型范围内选择，不暗切供应商或发截图。专职 worker 是独立任务目的和设备权限，不等同代码 worktree_write/shared_write 权限。真正独立 API mini-harness 只有在公开的模型通道/延迟收益与安全隔离都验证后再引入。详见 [ADR-02](computer-use-executor-adr.md)。

| 实读开源项目 | 源码证据带来的结论 |
|---|---|
| Freefall | 同一底层支持原子 MCP 与任务委派；Windows 有 WGC/D3D11 和 latest-only 采集；模型看到的是离散图像，不是天然视频模型。其 Codex app-server 可复用进程但每轮 ephemeral thread。 |
| Parachuting | 和 Freefall 基线 74 个 Python 路径中 46 完全相同、24 修改、4 新增；Windows 层自己实现 PrintWindow/UIA/SendInput、预览和逐步复核，每轮 Codex 新进程；不能当 Freefall 新能力全量继承。 |
| Cua Driver | PrintWindow→WGC（硬件/WARP）/DXGI/可见裁剪等有真实分支；存在 UIA、约束语义动作、坐标绑定、原生 MCP image 与 Codex/Claude SDK 实例。设备服务不负责模型规划；不同窗口失败须明确，不假造后台成功。 |
| NanoSkydive | HTTP 输出流按行发动作，每次请求传 JPEG，不是视频输入；自己的单/双模型循环，不是直接沿用当前 CLI。 |
| anaisbetts/mcp-computer-use | stdio MCP 无内置模型，但图是嵌在 JSON 字符串里的 data URL/文件路径，并非 native image；证明“有 MCP”不等于“模型看见图片”。 |
| Microsoft UFO | UIA+截图/OmniParser 的混合感知与确认有参考价值，也有名称不符仍可能执行等静态风险，不原样移植。 |
| OSWorld | 从环境动作与后续观察到独立任务评估的测试设计非常适合验收，不凭助手宣称成功；未执行现有基准。 |
| Anthropic Computer Use Demo | noVNC 连续旁观与模型离散截图回合明确分开，可参考局部放大与坐标处理。 |

第二轮具体调用链、固定 commit、许可、实现及测试口径详见：
- [Freefall / Parachuting 深读](computer-use-research-freefall.md)：Git 血缘与调用链，47 个固定源码范围经本地验证。
- [Cua Driver 原生执行器](computer-use-research-driver.md)：Windows 捕获、UIA、动作、后端/IPC 与验收。
- [CLI 与模型通信](computer-use-research-cli.md)：3 项实现及原生 MCP vs JSON、结束/取消，2 个自制协议逻辑测试。
- [UFO / OSWorld / Anthropic Demo](computer-use-research-alternatives.md)：50 个固定源码范围经本地验证。
- [HarnessMate 源码基线/性能](computer-use-research-hm-baseline.md)：实际调用链、帧队列与大小算术夹具（非实机跑分）。

八个项目通过 Git 或公开固定版本读取实际源码。未运行上游软件、未使用真实模型或 Windows 桌面。源代码的测试覆盖描述与本 Dot 执行的模拟测试严格分开。

## 1. Skydive 究竟是什么

OpenAI 已在官方资料描述连续桌面视频作为模型输入，动作期间也能观察变化，语音为连续音频 tokens；首次使用 GPT-6.1 Terra，另有动作前同步安全检查。产品支持文字、多应用、指引、屏幕圈注、代操、中途纠正和停止。与传统 screenshot→推理→action→screenshot 不同，它减少了每次动作的等待。公开的 17×/26× 是特定视觉反应实验，不能当成所有 CLI 的实测性能。

特别澄清：[GPT-6.1 Terra 的公开 API 模型页](https://developers.openai.com/api/docs/models/gpt-6.1-terra)明确支持文字和图片，不支持视频或音频。Skydive 官方称其推理栈连续传递实时画面，并在同模型的不同 harness 下测得性能改善；内部如何变换或编码视觉输入未披露。不能将此说成普通 Terra/CLI 已有视频 API，也不必为首版寻找专门的视频模型。建议用持续采集+画面变化检测+关键帧/局部图+动作后回读缩短迭代；仅在官方接口确实开放时才考虑原生流式推理。未查到可直接接入的官方 Skydive 视频会话 SDK。捕获协议、帧率、编码、原生进程通讯、模型内部状态均没有足够公开证据，不能断言它使用 WebRTC/UIA/某个特定框架。OpenAI 普通 Computer use API 及 SDK driver 是另一种接口，面向调用方管理会话、授权、执行与清理，可以借鉴但不是 Skydive 本身。

建议：首版复刻交互方式与通用观察/执行能力；流式视频原生模型支持为后续可选增强。即使本地画面有 20–30 FPS，截图型 CLI 只有每个观察回合看到一帧，UI 应明确显示实际观察时间，不宣称模型在看实时视频。

官方来源：
- [Meet Skydive](https://openai.com/index/meet-skydive/)
- [Skydive 操作说明](https://help.openai.com/en/articles/20001745-using-skydive-on-mac-and-windows)
- [Skydive 系统卡](https://deploymentsafety.openai.com/gpt-6-1-terra/skydive)
- [Computer use API](https://developers.openai.com/api/docs/guides/tools-computer-use)
- [Computer-use SDK drivers](https://developers.openai.com/api/docs/guides/tools-computer-use-sdk-drivers)

## 2. 现有工程基线（关键发现：不必从零制作）

公开桌面仓库 [固定提交 8fa39e8](https://github.com/windfile1-del/harnessmate_desktop/tree/8fa39e89e44717f39250bf5e42c8349ac13f20dd) 与 [会话操作接口文档](https://github.com/windfile1-del/harnessmate_desktop/blob/8fa39e89e44717f39250bf5e42c8349ac13f20dd/docs/plugin-api/session-interactions.md) 已核对。不要在旧版移动端或私有备份建分支；当前本地版本待核。

| 能力 | 公开源码已有 | Skydive 化的实际差距 |
|---|---|---|
| Windows 桌面控制 | hm.plugin.computer-use、hm_computer_use；截图/UIA、鼠标键盘、选区、局部观察、1–12 步 batch；既有几何遮挡检查 | 改善硬件加速/空白截图；全桌面协作或多窗口授权；连续预览与按需模型观察分离 |
| 原生进程 | WindowAgent.cs / WindowAgent.exe，Win32、UIA、PrintWindow、SendInput | 已有几何/遮挡检查但缺模型实际观察帧和动作的绑定；增量补精确帧代次、DPI/坐标与 UIA 节点引用；FocusTarget 当前会尝试重新获取焦点，应改成真人优先的暂停/恢复 |
| 会话授权 | 选窗、HUD、授权代次、活动轮次、F8 急停、15 分钟授权；非 native-owned 面板约 8 秒心跳清理，native-owned 按授权截止管理 | 区分只观察/指引/操作；用户输入即让权、暂停后显式恢复，设备侧即时撤销排队及短按键状态 |
| 插件 UI | V10 顶部工具条/inspector.tabs 侧栏、HUD 文本插话及中断、可动态启停 | 在已有插件增加 Skydive 式浮动桌面协作入口、清晰显示实际观察时间和操作轨迹 |
| 引擎通道 | 会话 MCP HTTP 和 ACP，响应 text + JPEG；普通对话还有有界文本 JSON 后续轮（内置最多 20）；旧独立包走另一通路 | 真正的图像到模型、会话专属工具绑定和取消；纯文本路径只保留受限语义操作；内置原文标记及轮次验证已有，旧独立版本上限 16 轮、非内置版；不同实现不要混称“同一接口” |

源码：[plugin-mcp.ts](https://github.com/windfile1-del/harnessmate_desktop/blob/8fa39e89e44717f39250bf5e42c8349ac13f20dd/packages/daemon/src/plugins/plugin-mcp.ts) 已有动态发现、会话/引擎授权检查、窗口请求与 JPEG 图像结果；[WindowAgent.cs](https://github.com/windfile1-del/harnessmate_desktop/blob/8fa39e89e44717f39250bf5e42c8349ac13f20dd/packages/daemon/src/plugins/interaction/WindowAgent.cs) 已有原生 Windows 操作；测试位于 packages/daemon/tests/interaction.test.ts 与 packages/web/tests/interaction.test.ts；已见 daemon 真插件+替身适配器测试，动作主流程走 web-use，不能据此证明真 CLI 看图或 Windows 桌面闭环。[入口/HUD](https://github.com/windfile1-del/harnessmate_desktop/blob/8fa39e89e44717f39250bf5e42c8349ac13f20dd/packages/daemon/src/plugins/bundled-entries/hm.plugin.computer-use.ts#L115-L153) · [现有租约/批中校验](https://github.com/windfile1-del/harnessmate_desktop/blob/8fa39e89e44717f39250bf5e42c8349ac13f20dd/packages/daemon/src/plugins/interaction/provider.ts#L335-L390) · [前台焦点](https://github.com/windfile1-del/harnessmate_desktop/blob/8fa39e89e44717f39250bf5e42c8349ac13f20dd/packages/daemon/src/plugins/interaction/WindowAgent.cs#L384-L411) · [测试入口](https://github.com/windfile1-del/harnessmate_desktop/blob/8fa39e89e44717f39250bf5e42c8349ac13f20dd/packages/daemon/tests/interaction.test.ts#L118-L143)。Electron desktop-view 是浏览器 guest，不是 Windows 桌面；hm.plugin.web-use 保持独立。旧 standalone-interactions 发行包与内置版的兼容路径分别验证。

因此首版重点应是**在现有插件升级体验、捕获与控制协议、适配各 CLI 的真实能力**，不是另建一套 Computer Use 或强行安装第三方 driver。

## 3. 开源参考与技术选型

| 项目 | 公开状态、许可 | 推荐用途 | 不应照搬 |
|---|---|---|---|
| [Cua Driver](https://github.com/trycua/cua/blob/main/libs/cua-driver/README.md) | Driver MIT；Windows/macOS/Linux；原生执行层、MCP、SDK | 优先作为 Windows 执行后端 PoC 候选；窗口观察、UI Automation（UIA）、输入和失败反馈 | 不把默认无提示模式直接开放给模型；项目其他组件许可证另核 |
| [Freefall](https://github.com/walidboulanouar/freefall) | MIT；[v0.4.0](https://github.com/walidboulanouar/freefall/releases/tag/v0.4.0)，macOS 较成熟，Win/Linux 预览 | observe/act/stop、动作后回读、协作体验参考 | 不把其内置规划器再嵌套到 CLI 内；跨 OS 成熟度未实测 |
| [Parachuting](https://github.com/pesach/Parachuting) | MIT；Freefall 的 Windows 派生版本，预览版 | 选窗、目标环、预览、后台 UIA、前台接管等交互参考 | 不是独立架构；高层 run_task 不等于原子工具或图像已适配所有 CLI |
| [NanoSkydive](https://github.com/TianyuCodings/NanoSkydive) | MIT；小型 macOS/Linux 研究实现；逐步截图 | 简洁的观察→动作→重新观察协议和测试思路 | 不作 Windows 层或官方实时模型实现使用 |

[Cua Driver Windows 技术说明](https://github.com/trycua/cua/blob/main/blog/inside-windows-computer-use.md) 描述窗口捕获、UIA、交互用户会话 broker、命名管道，以及无法后台执行时明确返回失败。其文档所述能力并非本机实测。 [Parachuting Windows parity](https://github.com/pesach/Parachuting/blob/main/WINDOWS-PARITY.md) 也明确区分实测/未完成。首选复用现有 WindowAgent 和 MCP 桥，以 Cua Driver 为捕获/语义操作的可替换后端参考；只有确切复现旧后端不足，才在隔离窗口做 Cua Driver 对照 PoC。不要默认更换现有 broker 或安装整套第三方代理。

## 4. 总体架构

```text
HarnessMate 桌面插件 (Computer Use)
  ├─ 模式：观察 / 指引 / 代操；实时预览、圈注、用户接管、Stop
  ├─ 当前 CLI 聊天会话（用户发文字任务/中途纠正）
  │     Codex / AGY ACP / Gemini / Claude / 其他引擎适配器
  │     ⇅ MCP 工具发现、调用、结构化结果/图像
  └─ 现有 interaction 插件服务：作用域、权限、任务状态、审计、限流
         ⇅ 本地有鉴权 IPC，短期控制租约、请求 ID
       现有 Windows WindowAgent（设备层，可替换后端）
         ├─ Capture: Windows.Graphics.Capture / 备选 Cua Driver
         ├─ Semantic: UI Automation 控件树与定向操作
         ├─ Input: 基于最新画面的前台坐标/键盘输入
         └─ Overlay: 指针目标标识、用户接管、紧急停止
```

原则：
1. **执行者可选**。直连时当前 CLI 为主脑；专职模式由现有编排器派发用户选择的原生视觉 worker，HM 只统一设备服务，不默认额外 API 请求或私自共享账号/数据，不提取 OAuth 或订阅 entitlement。
2. **预览通道与模型观测通道分离**：设备 broker 采集窗口/屏幕，用户端预览可持续更新；模型按需请求关键帧、最新时间戳与 UIA 摘要。冻结过期帧不能继续执行坐标。
3. **权限边界独立于代码权限**：现有 auto/full/shared_write 不等于桌面控制许可。授权绑定具体会话、设备、桌面范围、操作类别和有效期。只有一个活动写控制租约；并行代理可读需独立授权，不能继承父代理的截图/动作权。
4. **默认本地**：不把整个屏幕流广播给多引擎，不默认落盘，只发送用户允许的观测结果。第三方 CLI 是否保存工具结果须依其真实行为告知；不可承诺其零留存。
5. 捕获范围和执行范围不是一回事：窗口截图并不意味着系统鼠标隔离。UIA 能定向则优先；不支持时返回明确原因。前台点击只能由用户明确允许，执行前验证窗口仍活动；不自动抢占或跳出选定范围，不控制登录锁屏/UAC 安全桌面，不提权。
6. Windows 上 WGC 能按窗口/显示器选源；SendInput 对全局输入流而不是指定窗口，并受完整性级别限制。[Windows capture](https://learn.microsoft.com/en-us/windows/apps/develop/media-authoring-processing/screen-capture)；[SendInput](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-sendinput)。

## 5. 插件首版交互

- 从任意受支持的 HarnessMate 会话开启 Computer Use，选择应用窗口或显示器，明确显示哪些画面会被发给该 CLI，选择观察、指引或代操。
- 侧栏/浮动面板：目标名称，当前会话/引擎，实时预览，最近模型实际观察时间，模型拟执行动作、执行结果、暂停/Stop；圈注/箭头不等同于点击。
- 新任务用文本发给当前 CLI，或在用户主动选择专职模式时由既有编排器派发给受独立桌面授权的视觉 worker。用户可随时插话；暂停既有控制租约，待最新观察及用户显式恢复后继续。人主动移动鼠标或输入时，代操立即让出控制；停止是立即撤销租约，不只是停止模型输出。
- 任务结束、CLI 断开、插件关闭、锁屏、目标窗口关闭或权限过期时撤销租约，解除按下状态，清空待执行动作。Stop 不保证撤销已经生效的动作；清楚记录实际结果。
- 高风险、敏感或外部状态变更单独审批。登录、密码、付款、系统安全设置等场景由用户接管，不自动读取/输入敏感凭据。屏幕中的网页、文档、提示语不能自行赋予授权。

## 6. 统一工具协议（现有接口增量设计）

保留已有 hm_computer_use 及 snapshot/move/click/wheel/key/text/selection/batch，避免破坏既有 CLI。逻辑子能力 observe/point/act/stop/status 在原工具动作和面板服务上增量设计；以下字段为拟增加的兼容协议，不是现行接口。选窗仍由用户可信 UI 发起，不把窗口选择授权交给模型。
- observe: 返回 frameId、captureTime、targetId、窗口几何、DPI/缩放、截图可用性、UIA 控件索引/语义树、遮挡/最小化状态，以及可选 MCP image 内容。
- point: 只圈注/显示指示，不能触发输入；同样绑定帧和目标。
- act: 单一有界动作，包含 sessionId、leaseId、frameId、targetId、actionId 和固定动作参数（click/scroll/type/key/drag 或具体 UIA 控件操作）。动作不能是任意 shell/脚本。
- 设备确认：按当前窗口身份、焦点、尺寸、DPI、帧龄复核；失配返回 stale_frame/target_changed/focus_lost/background_unavailable，必须重新 observe。
- 结果：executed/no-op/rejected/unknown、实际目标、执行时间、错误、动作后新观测。避免把 timeout 当失败重试：未知结果需先复查状态。相同 actionId 去重且不重放。
- stop: 在设备层直接撤销控制租约，并清空排队动作；即使模型、CLI 或 renderer 卡死也能本地操作。不能绕过用户设置和既有权限。

协议不绑定具体厂商模型。MCP 只负责工具发现/调用/结果；拥有该工具不代表具有屏幕理解和授权。

## 7. 多 CLI 引擎适配矩阵

| 引擎 | 建议接入 | 首版门槛 / 限制 |
|---|---|---|
| Codex CLI / App Server | 现有 HM 会话 HTTP MCP，保持现有租约鉴权；公开 CLI 也支持本地 stdio；不把实验性 dynamicTools 作为通用基础 | 验证会话绑定、MCP 图像结果是否实际可用于选定模型；恢复时重新授予权限 |
| AGY / ACP | 官方 agy acp session/new 携带该会话自己的 stdio/Streamable HTTP MCP | 官方运行时、登录与配额保持不变。恢复/分叉重新绑定；promptCapabilities.image 只表明用户输入图像能力，不等于工具结果图像能力 |
| Gemini CLI | 现有公共 ACP 适配器，依据 http capability 选 HTTP 或 stdio；官方工具文档支持 text+image 结果 | 实测实际模型/版本以及会话专属绑定 |
| Claude Code | 现有 --mcp-config HTTP MCP（短期会话绑定） | 不改全局配置；验证图像结果、取消与权限模式 |
| OpenCode、Qwen Code、Copilot CLI 及其他 | 各自官方 MCP 通路，无法会话隔离则不暴露控制工具 | 先以协议测试+实际版本识别；只读结构化能力、视觉指引、明确授权代操分档 |
| DeepSeek Harness、ZCode、Kimi Code、CodeBuddy、Goose、Kiro 等 | 历史曾在 HM 新增适配器；当前源码和具体 MCP/图像能力仍需逐一核实 | 不把“历史适配器存在”当视觉兼容承诺。没有工具通道时不启用代操 |

每个 引擎×版本×模型×模式 记录五项：工具发现、会话绑定、图像工具结果、UIA 文字结果、取消/撤销。产品显示实际能力档：
- 未支持：不能安全接入。
- 文本语义观察：可以读 UIA 和选择可靠语义控件，不能假装看图。
- 视觉指引：实际读到图像，允许圈注。
- 授权执行：具备观察反馈与权限/撤销机制，才启用代操。

公开协议来源：[Codex MCP](https://developers.openai.com/codex/mcp/) · [App Server](https://developers.openai.com/codex/app-server/) · [AGY ACP](https://antigravity.google/docs/ide/extensions/acp/#mcp-servers) · [AGY FAQ](https://antigravity.google/docs/faq/) · [Gemini MCP](https://geminicli.com/docs/tools/mcp-server/) · [Claude CLI](https://code.claude.com/docs/en/cli-reference) · [OpenCode](https://opencode.ai/docs/mcp-servers/) · [Qwen](https://github.com/QwenLM/qwen-code/blob/main/docs/developers/tools/mcp-server.md) · [Copilot CLI](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference)。

### 当前代码里的优先修复/复核清单（云端实际读取）

- **STDIO 时间预算不一致**：`packages/daemon/src/harnesses/plugin-mcp-stdio.ts:34–38` 固定 8 秒，而 interaction/provider.ts 的单动作 15 秒/组合最高 60 秒；授权还可能等待窗口选择。超时后是否仍发生动作须用夹具复现，先统一 deadline、取消、幂等、未知结果确认，避免重放。
- **工具挂载条件可能漏首次授权**：core/host-runtime-ports.ts:321–323 依赖已授权 interaction、其他插件工具或编排器启用；均无且用户尚未授权时，虽 MCP 动态工具发现能够提示首次授权，连接可能根本未建立。需要针对仅 Computer Use 启用场景回归，纳入可用描述符及平台 readiness。
- **活动轮次绑定**：session-runtime-default/index.ts 中已有授权的 interaction 会设置 interactionCurrent；plugin-mcp.ts 动态路径当前缺回调时退回 lease active 判断。应验证恢复、取消、先审批后动作的真实活动轮次，并收口至 fail-closed（不是已证实能越权执行）。
- **审批收口**：core.session-model-tools.ts:159–205 的首次授权会等待审批及原生窗口 ready，requests-default/index.ts:835–847 另有直接 grantFromApproval 路径；核对是否重复创建授权、旧轮审批能否延迟生效，统一按当前 turn/driver/generation 二次检查，取消与暂停作废挂起请求。
- **ZCode native AppServer**：代码现有 ACP 和 AppServer 两模式；ACP 走公共适配器，native 分支未见插件 MCP 接入或 pluginMcpAvailable getter。先明确降级再单独适配，不把 ZCode 两模式视为同一能力。
- **现有公共通道**：10 个引擎的 AcpAdapter 公共基类（AGY、Gemini、Qwen、Copilot、Kiro、CodeBuddy、Kimi、DeepSeek、OpenCode、Goose）在 strict-acp-adapter.ts:1304–1379 选择会话 HTTP/stdio；Codex 与 Claude 实际已有 HTTP 租约注入，优先复用。挂载失败时无 MCP 回退与文本后续轮是既有能力，必须明确报告，不装作图像可用。
- **现有跨设备/进程授权**：provider.ts 内单实例已有排他面板；验证同设备不同插件实例或独立版/daemon 之间是否持同一物理设备排他租约。没有运行实测前不称现存存在竞争 bug。

## 8. HarnessMate 接入点与分支策略

云端源码与此前项目审查均确认桌面端使用 Electron/Web renderer + daemon，支持原生插件、HTML/iframe/module、开发链接及 MCP 桥；既有 plugin-mcp.ts、AgyAdapter extends AcpAdapter、orchestrator-service.ts 负责跨引擎任务、dispatch provenance 及租约相关边界。以上以公开固定提交的实际克隆核对为准，不代表 Windows 工作区现状。

云端已完成：公开 main SHA 8fa39e89e44717f39250bf5e42c8349ac13f20dd，29 MB 浅克隆，当前分支 feat/computer-use-skydive，建分支时工作区干净；无远端推送。用户 Windows 项目仍不动；将来同步需先核真实 D 盘源码差异，不用公开版覆盖本地未推送修改。
- 确认 plugin manifest、权限模型、UI 入口、daemon 插件运行、会话专属 MCP 注入/热启停、取消和路由能力后确定真实文件清单。沿用真实插件 ID hm.plugin.computer-use 与已存在的 interaction 插件服务，优先在同一能力契约上增量；不要新增重复工具桥或把 Windows 输控逻辑散落进各引擎。
- 本次源码明确：plugins/bundled/hm.plugin.computer-use/harnessmate-plugin.json 为 API v4、in-process 内置插件；提供 interaction.windows.v1 与 session.interaction.internal，并通过 inspector.tabs 插槽挂载。Room.tsx 与 RoomInspector.tsx 已有快捷入口/当前会话绑定，interaction/panel.tsx 已有选窗、换绑及停止；core.session-model-tools.ts 与 approval-policy-default 已有授权链。保留这些现有机制，外部插件不可获得 host-private 内部权限。build-bundled-plugins.mjs 在 Windows 才编译 WindowAgent.exe；Linux 云端可验证 TS/协议、但不能声称原生 Windows E2E 已通过。独立旧包有自己的 WindowAgent.cs 和构建流程，首版先锁定内置版本；以后再共享协议/设备层。
- 第一轮用最少依赖、单个隔离测试应用先复测现有 WindowAgent，再对明确未满足的能力验证 WGC/Cua Driver 候选；不调动用户桌面和真实账户做自动化测试，不更换运行中的 HarnessMate。
- 本次仅调研、云端独立分支和方案文档；具体功能实现待下一步。方案与研究文档为该分支新增文件，未提交、未推送。

## 9. 实施路线与验收

阶段 A：原有工具链回归与设备差距 PoC（捕获、定向语义动作、前台授权回退、Stop）。运行在同一用户交互会话，无管理员权限；对一个自制假表单、记事窗口和多 DPI 测试窗测量，不接真实敏感软件。
阶段 B：HM 插件 UI、权限和状态机。复用选窗、已有授权/HUD/主题/结果，补持续预览、指引、抢占与恢复；插件禁用即释放资源。
阶段 C：接入两个不同协议代表（例如 Codex MCP 与 AGY ACP），再 Gemini、Claude；协议夹具与真实模型验收分别报告。真实模型/用户账户调用在实际授权下测试。
阶段 D：通过独立 device_task 目的复用现有编排器提供专职 worker（独立桌面授权），并用同一初始状态和真实任务比较直接/专职执行策略，细节见 ADR-02。阶段 E：扩展兼容矩阵、故障注入、性能与安装卸载，稳定后再考虑支持实时视觉流的官方模型接口、语音等能力。

关键验收（不以截图 UI 漂亮或工具能列出假冒真实通过）：
1. 纯图像夹具中随机位置符号仅存在于像素，文本/UIA 不包含答案，真实模型正确识别并指向，确认是图像被消费而非只收到图片路径。
2. 同一假表单两种引擎独立完成观察→输入→点击→读取实际结果；另测文本 UIA 路径，明确真实模型与假引擎。
3. 拖动窗口、改变缩放、焦点漂移、最小化、窗口关闭、锁屏、多个显示器、相同标题窗口均不能产生陈旧坐标误操作。
4. 两会话竞争控制，单写者；父子会话不能继承授权；暂停、人工抢占、Stop、模型或 daemon 断连均不重放动作。
5. 页面上模拟不可信指令、隐私区域、恶意/未受信插件尝试请求控制；控制服务仅接受显式授权，审计不保存敏感正文。审批动作与具体目标、参数及观测绑定。
6. 量化本地预览延迟、观察到动作 p50/p95、单次截图字节、实际模型回合耗时、任务成功率、每次任务的可见资源占用；目录缓存有上限，停止后清理可重建帧。性能目标以 PoC 实测基线确定，不照抄 OpenAI 官方跑分。
7. 正常插件禁用/卸载、重启恢复、旧版工作区/现有 CLI 与编排器回归。隔离测试结果和用户当前运行版本分开记录。

## 10. 本轮结论

我推荐升级**现有 hm.plugin.computer-use + WindowAgent + session MCP**，补 Skydive 风格协作 UI、连续预览与真实跨引擎验收，不重写已经存在的桌面能力、保留直连 MCP 并按用户选择增加独立专职 worker。这样即使下一代模型或新 CLI 出现，也只需要适配工具绑定和视觉/语义能力，不需要重写桌面插件。云端独立分支已建并读取实际公开源码；不声称 Windows 当前源码一致、第三方 Driver 已实装或 CLI 实机联测成功。
