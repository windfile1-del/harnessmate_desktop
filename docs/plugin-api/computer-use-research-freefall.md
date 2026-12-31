# Computer Use 深度源码调研：Freefall 与 Parachuting

核查日期：2026-12-29。目标：为 HarnessMate（HM）新增可跨 CLI 引擎共享的 Computer Use 插件，首版文字输入。本附录是静态源码审查，不是安装体验或 OpenAI Skydive 内部代码的反编译；以下调用链、上限、测试内容均固定在所列 Git 提交，不把 README 的产品宣传等同实际能力。

## 1. 取证版本与代码血缘

- Freefall：实际 `git clone --depth=1 --single-branch --filter=blob:none`，HEAD [97f98bf46f8c0a16b076d06df7ee9cda64954deb](https://github.com/walidboulanouar/freefall/commit/97f98bf46f8c0a16b076d06df7ee9cda64954deb)，提交日期 2026-12-29 09:37:34 +0100。1677 个 Git 跟踪文件。其 [v0.4.0 release](https://github.com/walidboulanouar/freefall/releases/tag/v0.4.0) 与当前 HEAD 非同一提交，故下文按 HEAD，不将 HEAD 的功能全部追溯到发行包。
- Parachuting：同样浅克隆，HEAD [32d11ec829f7fcd6e971f3666e79ac2be6127c64](https://github.com/pesach/Parachuting/commit/32d11ec829f7fcd6e971f3666e79ac2be6127c64)，提交日期 2026-12-21 01:43:13 -0500。141 个跟踪文件。
- 对照基线实际 shallow fetch：[dc2e9f454c8125ddbcc7c9828c68d53159d7dcc0](https://github.com/walidboulanouar/freefall/commit/dc2e9f454c8125ddbcc7c9828c68d53159d7dcc0)，即 Parachuting README 标明的 Freefall 来源。用 `git ls-tree -r` 对照路径和 blob SHA，不以文件名相同判断代码相同。Freefall 基线 `src/freefall/` 共70个路径，Parachuting 共74：46个与基线字节完全相同（包括 macOS 相关旧模块）、24修改、4新增（`audio/local_speech.py`、`windows.py`、`windows_audio.py`、`windows_cli.py`）。和当天 Freefall HEAD 对比仅1个完全相同，70个同名但改变，说明两条分支已明显分化。不能视作两个独立从零实现，也不能假设 fork 继承父项目当天的功能或安全修复。
- 源码体量（Git 跟踪文件按前缀和扩展名 py/rs/swift/cs/ps1/xaml 统计，含同前缀子目录测试、注释/空行，不代表逐行审查覆盖率）：Freefall Python 148个/62,295行；Rust Windows 26个/13,048行；Rust core 23个/11,421行；Rust protocol 3个/1,590行；Swift app/Sources 118个/35,566行。Parachuting Python 74个/12,624行；Windows 原生目录33个/7,435行（WPF、UIA/Win32、进程桥、配置、安全、任务循环等）。逐层读取关键函数、协议、回归测试；未声称阅读全部1677个文件。
- 两仓库当前根 LICENSE 均为 MIT（Freefall contributors），可借鉴与移植（保留版权及许可），并需核对所选依赖/模型工件独立许可证。不要安装其未签名预览二进制；本轮仅下载和检查 Git 源码，无构建、模型调用、第三方脚本或桌面输入。

## 2. Freefall：真实结构不只是一个 macOS 原型

### 2.1 运行架构及 Windows 捕获

```
Windows native Rust / macOS Swift client
   capture + UIA/AX + local input arbiter
   ⇄ WebSocket (binary JPEG + metadata / JSON command + receipt)
Python Brain Session: FrameRing / Provider / Brain / WireGate / WireSink
   ⇄ OpenAI/Anthropic/Gemini 等，或用户已授权的官方 Codex CLI
External MCP → local control IPC → 同一 Brain Session
```

不是“直接调用 OpenAI Skydive 模型”的实现，也没有证据表明它复制了 Skydive 服务端的专有训练/流式推理系统。Windows 上游已有真实原生后端，不应因旧 README 把它判断成 MSS/PyAutoGUI 小样。

| 调用链/证据 | 实际行为与 HM 可移植点 |
|---|---|
| [Windows 客户端 lib.rs:83–163](https://github.com/walidboulanouar/freefall/blob/97f98bf46f8c0a16b076d06df7ee9cda64954deb/clients/windows/src/lib.rs#L83-L163) | `run_real` 确保 brain 存在，绑定目标，创建本地 backends 和 monitor，交给 core runner。无文字命令仅连接检查，不截图。默认整显示器，Private 模式才选应用；HM 应反过来默认只共享用户选择的窗口。该 Windows 入口是命令行客户端，不是 macOS 浮动气泡桌面 UI 的移植。 |
| [win/capture.rs:63–134](https://github.com/walidboulanouar/freefall/blob/97f98bf46f8c0a16b076d06df7ee9cda64954deb/clients/windows/src/win/capture.rs#L63-L134) | D3D11 硬件设备 + BGRA + multithread protection；GPU 纹理复制至 staging，Map 后按实际 RowPitch 复制，最后 Unmap。是真 WGC/D3D，而非桌面裁图假装窗口。源码中每次 read 都创建 staging texture，不能声称零拷贝；HM 优化可按尺寸复用 staging。 |
| [同文件:174–277](https://github.com/walidboulanouar/freefall/blob/97f98bf46f8c0a16b076d06df7ee9cda64954deb/clients/windows/src/win/capture.rs#L174-L277) | CreateFreeThreaded 帧池；FrameArrived 循环抽空帧池、替换 latest slot 并 Close 老 buffer。解决 Windows 队列塞满后拿到旧帧的问题。首帧有限等待，尺寸增长重启 capture 后等待新帧，错误丢弃 stream。无像素的最小化/缩放帧忽略，内部可能保留上一张；必须结合上层 visibility/frames_held，不能把缓存帧当有效点击依据。 |
| [同文件:342–365, 373–432](https://github.com/walidboulanouar/freefall/blob/97f98bf46f8c0a16b076d06df7ee9cda64954deb/clients/windows/src/win/capture.rs#L342-L432) | 识别 Session 0、WGC 不支持/系统拒绝等失败；每轮刷新 monitor 布局，改变布局丢弃对应 stream。独立 monitor 与 HWND stream；后端不可用明确报错。 |
| [同文件:490–574](https://github.com/walidboulanouar/freefall/blob/97f98bf46f8c0a16b076d06df7ee9cda64954deb/clients/windows/src/win/capture.rs#L490-L574) | 全屏与私有目标分离。Private 按绑定 PID+进程启动时间、窗口边界与层叠顺序抓取本应用每个 top-level window，先后复查 owning process，拒读的副窗口画黑，非授权窗口不被混入；主窗口失败时不给可操纵图。前后探测密码管理器矩形再遮蔽。不是通用像素脱敏，仍需 HM 独立授权，且窗口内容可能有其它敏感数据。 |
| [frame.rs:14–28](https://github.com/walidboulanouar/freefall/blob/97f98bf46f8c0a16b076d06df7ee9cda64954deb/clients/windows/src/frame.rs#L14-L28)、win/jpeg.rs:29–80 | 长边最多1920、保比例缩放（含纵屏）；WIC JPEG。记录原始物理区域与缩略图尺寸，不能把模型图上的坐标直接当屏幕逻辑坐标。 |
| [core/session.rs:482–614](https://github.com/walidboulanouar/freefall/blob/97f98bf46f8c0a16b076d06df7ee9cda64954deb/clients/core/src/session.rs#L482-L614) | 重新枚举 layout/窗口，生成 capture plan；目标隐藏先发送 held 状态，不继续展示陈旧帧；捕获开始时间、seq、region、display、scale 和 JPEG 通过 binary+metadata 传送，跟随 UIA table。成功恢复先清除 held 再送新帧。 |
| [core/runner.rs:492–569](https://github.com/walidboulanouar/freefall/blob/97f98bf46f8c0a16b076d06df7ee9cda64954deb/clients/core/src/runner.rs#L492-L569) | **Windows native task loop 是每秒 regular capture，动作后按250ms repaint（连续动作500ms）调度补帧**，消息泵最多100ms等候，并不等于模型每秒看30帧。实时预览的帧率与模型观察速率应独立。 |

### 2.2 macOS 预览、模型供图与降耗

- [Capture.swift:40–44,237–246,629–837](https://github.com/walidboulanouar/freefall/blob/97f98bf46f8c0a16b076d06df7ee9cda64954deb/app/Sources/FreefallClient/Capture.swift#L629-L837)：ScreenCaptureKit 默认4fps、长度1280、JPEG质量0.7、1s heartbeat。SCFrameStatus + 亮度差异，变化时发送；heartbeat 仍执行隐私检查，像素、几何 / 遮蔽一致才复用 JPEG。无回调的静止桌面主动补拍。应用切显示器/移动 region 时暂停旧几何帧。建议 HM 实现相似最新帧缓存、图像 hash/change detection 和动作后强制补图；预览与模型结果双管线。
- [UI/Overlay.swift:10–35,317–489](https://github.com/walidboulanouar/freefall/blob/97f98bf46f8c0a16b076d06df7ee9cda64954deb/app/Sources/FreefallClient/UI/Overlay.swift#L317-L489) 与 [DrawOverlay.swift:204–320](https://github.com/walidboulanouar/freefall/blob/97f98bf46f8c0a16b076d06df7ee9cda64954deb/app/Sources/FreefallClient/UI/DrawOverlay.swift#L204-L320)：透明 NSPanel 气泡/画层、默认鼠标穿透、确认区域可交互；非 Windows overlay 实现。HM 可借交互姿态，在 Windows 做带动作轨迹/Stop 的点击穿透浮窗，不能直接复用 Swift。
- [server/session.py:883–963](https://github.com/walidboulanouar/freefall/blob/97f98bf46f8c0a16b076d06df7ee9cda64954deb/src/freefall/server/session.py#L883-L963)：对输入 media 检查种类、单调 seq、JPEG 实解码与16MP上限；同图复用已验证 JPEG；privacy guard 先于 ring，失败帧不进模型。ring 中的时间戳、generation、changed 与迟到 metadata 分离；[capture/ring.py:18–90,123–177](https://github.com/walidboulanouar/freefall/blob/97f98bf46f8c0a16b076d06df7ee9cda64954deb/src/freefall/capture/ring.py#L18-L90) 有界最新帧、线程安全通知及等待动作后的图像。这比录全屏视频并不断提交模型更适合普通 CLI。
- [brain/loop.py:8271–8400](https://github.com/walidboulanouar/freefall/blob/97f98bf46f8c0a16b076d06df7ee9cda64954deb/src/freefall/brain/loop.py#L8271-L8400)：每轮取最近若干 frame、对应尺寸和 seq 的元素表，补必要的局部 zoom，任务/历史动作反馈/上下文组织成系统和用户消息，模型只在这一轮看图。具体 [OpenAI adapter:15–62](https://github.com/walidboulanouar/freefall/blob/97f98bf46f8c0a16b076d06df7ee9cda64954deb/src/freefall/providers/openai_responses.py#L15-L62) 把 JPEG 编码为 image data URL，Responses SSE 流输出、store=false、复用 HTTP 连接。其他 provider 提供自己的适配层。
- [live/agent.py:524–583](https://github.com/walidboulanouar/freefall/blob/97f98bf46f8c0a16b076d06df7ee9cda64954deb/src/freefall/live/agent.py#L524-L583)：另有真正长期 Live 会话的帧推送入口；按活动/后端 FPS 限速、最新帧优先；相同画面跳过，部分后端偏好 crop 时小变化用带坐标和原图尺寸的裁剪，网络失败结束。这个 Live 分支与按回合截图的 CLI 不是一个协议；首版 HM 不需要依赖实时多模态服务，后续才能讨论语音/持续推理。

### 2.3 命令流、原子执行和终止

- [brain/loop.py:8534–8660](https://github.com/walidboulanouar/freefall/blob/97f98bf46f8c0a16b076d06df7ee9cda64954deb/src/freefall/brain/loop.py#L8534-L8660) 读取模型 streaming delta，StreamGuard 去重并检测乱序/分叉，LineParser 等完整行才交给安全评估和 dispatcher，完成标记后忽略后续命令；token 截断不会把残缺坐标误当合法点击。取消时终止 dispatch/assessment/watchers。**降低首动作延迟靠流式完整命令，不代表跳过执行确认。** HM 首版 CLI 工具调用不一定能逐 token 拿命令，应只在结构化工具请求完成后执行；没有完整 idempotency 时不要并行输入。
- [server/dispatch.py:116–140,426–526](https://github.com/walidboulanouar/freefall/blob/97f98bf46f8c0a16b076d06df7ee9cda64954deb/src/freefall/server/dispatch.py#L426-L526)：WireSink 根据原 frame 映射检查 mode/geometry/current focus，附 cmd_id、frame_seq、mode 等发给客户端，等待 command receipt。stale() 对区域/比例/尺寸变化立即拒绝；超过1.5s且画面变化比小局部；元素动作每次重新查询。其短窗口允许旧截图，不能照搬当绝对安全；HM 推荐 frameId、one-use、审批后再次校验目标和场景。
- [core/session.rs:762–846,995–1073](https://github.com/walidboulanouar/freefall/blob/97f98bf46f8c0a16b076d06df7ee9cda64954deb/clients/core/src/session.rs#L995-L1073)：客户端独立核 mode，按 retained frame 的映射转坐标；元素引用必须带 table、n，重读树匹配 role/name/identifier/bounds，禁用或 stale 拒绝。dry-run 仅返回计划；Background 拒会抢焦点的 Focus，安全字段另作判断。
- [win/ax.rs:231–325](https://github.com/walidboulanouar/freefall/blob/97f98bf46f8c0a16b076d06df7ee9cda64954deb/clients/windows/src/win/ax.rs#L231-L325) 按绑定进程枚举 UIA 顶层窗，Store Frame host 映射至 CoreWindow，UIA BuildCache + 深度/数量预算、密码字段不读值，Invoke/Toggle/SelectionItem/ExpandCollapse/Value/LegacyIAccessible 等优先。不是 OCR-only；网页 canvas/古旧 app 仍可能缺元素。
- [win/input.rs:461–479,538–641,706–789](https://github.com/walidboulanouar/freefall/blob/97f98bf46f8c0a16b076d06df7ee9cda64954deb/clients/windows/src/win/input.rs#L538-L641)：后台 raw 路径是窗口消息而非鼠标全局移动；键入绑定目标、读回字段，歧义/失败不称成功；UIA 超时缩短而非用20s默认长等待。Drive 才经真实 SendInput（用事件标识区分自身输入，用于人机控制仲裁），校验修饰键与接收窗口。后台不适用于全部应用，不能无条件无感代替前台。
- [core/safety.rs:84–159](https://github.com/walidboulanouar/freefall/blob/97f98bf46f8c0a16b076d06df7ee9cda64954deb/clients/core/src/safety.rs#L84-L159)、[core/session.rs:706–760,909–952,1100–1129](https://github.com/walidboulanouar/freefall/blob/97f98bf46f8c0a16b076d06df7ee9cda64954deb/clients/core/src/session.rs#L1100-L1129)：Esc 双按 kill；忙时真实键鼠动作 interrupt，3次鼠标移动/250ms作为 takeover，Background/Guide 不因用户正常操作其它窗口自动打断；停止释放已按输入、清队列、NACK 和结果。windows/lib.rs:47–59 明示管理员窗口拥有焦点时 Esc 可能收不到，HM 首版不跨提权桌面，必须有独立 Stop 按钮/进程退出兜底。
- [brain/loop.py:10365+,10998–11075](https://github.com/walidboulanouar/freefall/blob/97f98bf46f8c0a16b076d06df7ee9cda64954deb/src/freefall/brain/loop.py#L10998-L11075) 另有动作后等待 UI 稳定、核验输入字段/应用/状态和完成声明；失败不继续无限重试，独立 decider 可以判断 done，不是模型说完就结束。大量应用特例/提示词（brain loop 自身约1.2万行）是实际迭代复杂性，反证通用化不能只包三条截图点击函数。HM 先做执行 receipt + 新 frame + 用户可读结果，后续引擎基于反馈验证完成；不要把另一个 agent loop 包进 HM。

### 2.4 多 CLI 的证据与限制

[MCP 源码 57–241](https://github.com/walidboulanouar/freefall/blob/97f98bf46f8c0a16b076d06df7ee9cda64954deb/src/freefall/mcp/__init__.py#L57-L241)：外部 client 通过 stdio/带认证的 HTTP MCP；Windows 本地控制查 endpoint token 走 loopback TCP，Unix 走 socket + token。无远端 brain 则创建本地 session（安全上 HM 不应 silent fallback 到另一台桌面）。observe 确认 JPEG 以真正 MCP ImageContent 返回，metadata 按 TextContent 返回。另有 run_task/status/tasks/act/point/decide/stop/set_mode；act 是最多12条命令文本，未显式接收调用者观察时的 frameId，[session.py:3028–3130](https://github.com/walidboulanouar/freefall/blob/97f98bf46f8c0a16b076d06df7ee9cda64954deb/src/freefall/server/session.py#L3028-L3130) 先 fresh 再 raw；即使内部执行 stale guard，调用者用旧图坐标随最新图执行的 TOCTOU 仍需 HM 通过 frame-token 绑定解决。set_mode 只 idle 时允许，Drive 同意由客户端，provider/decider egress 需在本地许可配置内。

另一个容易被忽略的实现：[providers/chatgpt.py:1–33,1088–1207](https://github.com/walidboulanouar/freefall/blob/97f98bf46f8c0a16b076d06df7ee9cda64954deb/src/freefall/providers/chatgpt.py#L1088-L1207)。它使用官方已登录 Codex `app-server` JSON-RPC（不是访问 OAuth token 或反代订阅接口）；app-server 进程按 binary/event loop 复用并可预热，每轮 ephemeral thread/start 和 turn/start，inline data URL 图像、仅动态工具 freefall_commands，禁 shell/其它 MCP 并在运行后核验；对意外工具/重复 callId 做拒绝或去重。**每轮是新临时 thread、Freefall 持有历史，不是复用原始开发会话。** 它证实官方进程调用与图像适配技术是可行路径，不能由此断言其它 CLI/账户/模型均允许或支持，也不意味着可绕过提供商的使用边界。HM 若用现有 CLI 会话做主控，应让各 adapter 注册同一 HM MCP 工具，图像在支持时走原生多模态内容，而非复制其 planner 和账号接口。无图像能力时诚实声明仅 UIA 文本，或由用户授权的独立视觉辅助引擎；不自动上传、不伪造图片解读。

## 3. Parachuting：独立 Windows 控制环，不是今天 Freefall 的 Rust client

```
WPF Panel → Program.ExecuteTask: 本地 capture → local direct / Planner.Think
                 ⇅ JSON lines worker (Python)
               one validated Plan  ← API vision 或单轮 Codex CLI
           fresh capture → review → fresh capture → Execute
           native UIA / foreground SendInput → read back / next capture
MCP parachuting_run_task → 新 human-review panel → 文本结果
独立 LiveMedia/LiveSession → local preview / 按许可只读分析，不连接执行器
```

| 源码位置 | 实际运行逻辑/适合 HM 的细节 |
|---|---|
| [Controls.cs:94–177](https://github.com/pesach/Parachuting/blob/32d11ec829f7fcd6e971f3666e79ac2be6127c64/windows/Controls.cs#L94-L177) | EnumWindows 管理目标列表，排除自身/不可用/最小化；身份 PID/thread/startTime 比较，HWND 再利用不继承旧态；每次 Lookup 重查 Never share；对 GetWindowRect 绑定，DWM extended frame bounds 拒绝不可见边缘动作，线程采用 per-monitor DPI。 |
| [Controls.cs:196–316](https://github.com/pesach/Parachuting/blob/32d11ec829f7fcd6e971f3666e79ac2be6127c64/windows/Controls.cs#L196-L316) | PrintWindow full-content 失败再常规 capture，黑帧拒绝；前后查密码框遮蔽，校验 window identity/geometry/layout；Capture（可用于输入）与 CapturePreview（绝不授权输入）分离。动作 frame 仅可消费1次、有120s过期。授权前图像比较：不带位置的动作要求完全相同，局部点击要求点击邻域129px方框完全一样且全图变化小；与动作后 VisiblySame（允许轻微变化）不同，不要用宽松效果比较替代授权。相比 WGC，PrintWindow 可能对 GPU 渲染/弹窗/最小化/部分窗口失败，不冒用桌面 fallback。 |
| [Controls.cs:358–406](https://github.com/pesach/Parachuting/blob/32d11ec829f7fcd6e971f3666e79ac2be6127c64/windows/Controls.cs#L358-L406) | UIA ControlView BFS 上限640个，跳过 offscreen/password、编辑字段用占位标签不读值/后代，将交互类别与中心点先列出；精确无歧义 NamedButton 作为局部命令处理。HM 建议元素ID绑定一帧，不只传文本相似的按钮坐标。 |
| [Program.cs:530–665,696–753](https://github.com/pesach/Parachuting/blob/32d11ec829f7fcd6e971f3666e79ac2be6127c64/windows/Program.cs#L530-L665) | WPF 主循环自身拥有任务状态、取消、局部命令、只读/控制模式、截图、模型调用；披露 provider/endpoint 与图像/标签/历史，获得 task sharing 许可；用户切回/状态变化后权限重新确认。它不是直接接上父项目脑组件。 |
| [Planner.cs:11–96](https://github.com/pesach/Parachuting/blob/32d11ec829f7fcd6e971f3666e79ac2be6127c64/windows/Planner.cs#L11-L96) | 每请求1个 Python worker（而非每操作起 Python），stdin JSON line、stdout typed 状态与最终 Plan，HTTP连接仅该任务复用。token 取消停止进程、释放临时截图/schema/answer。该思路适合 sidecar IPC（HM 应优先具名 pipe/stdio，不在磁盘转截图）。 |
| [windows.py:110–238,241–306](https://github.com/pesach/Parachuting/blob/32d11ec829f7fcd6e971f3666e79ac2be6127c64/src/freefall/windows.py#L110-L238) | 解析 JPEG 后长边1280、quality87，UIA 坐标投影对应 provider 像素或0..1000归一系，最多160个标签；每轮模型只能提出一个 next command 或问/完成，流式文本收集完才严格 parse+重新映射至原图；不让 SSE 的半条指令执行。Background 禁键盘/拖拽/移动等，并显式选择 writable field（语义是替换整个字段）。 |
| [windows.py:44–100](https://github.com/pesach/Parachuting/blob/32d11ec829f7fcd6e971f3666e79ac2be6127c64/src/freefall/windows.py#L44-L100) | Codex 默认策略是每轮重新启动官方 CLI 一次；通过本地临时 JPEG+极窄输出 JSON schema，ephemeral/read-only，在隔离目录，仅返回一条命令；超时175s；Windows Job Object 保证 worker 停止时杀 CLI 子进程，并移除截图文件。与 Freefall 新版 app-server 复用进程形成实际差异。HM 不应重启现有 CLI 或为同一用户再创并发模型会话；走已存在 adapter 工具机制。 |
| [Program.cs:370–407,775–875](https://github.com/pesach/Parachuting/blob/32d11ec829f7fcd6e971f3666e79ac2be6127c64/windows/Program.cs#L775-L875) | 每动作截图、规划、fresh capture 比对、Approval UI（红环和动作详情）、确认后再次 Capture/Matches 同一目标才 Execute。Preview 无点击；Walkthrough 是人做。执行后查变化，重复停滞/两次无变化停止，区分“模型回答/已发输入/效果未确认”；不把“点击已发送”等同结果完成。上游此 loop 的 done 主要依赖模型，并非 Freefall 当前独立 done verifier。 |
| [Controls.cs:480+,749–857](https://github.com/pesach/Parachuting/blob/32d11ec829f7fcd6e971f3666e79ac2be6127c64/windows/Controls.cs#L749-L857) | Background：AutomationPattern 语义调用，不自动升级 Drive；检测异步 UIA 抢前台后停止而不是当作没执行重试。Drive：前台切换等待、实际指针/焦点归属、密码保护、SendInput 与坐标检查；动作枚举/文本长度/滚动范围等均客户端白名单。无法保证所有第三方 UIA 同步 COM 调用可立刻取消，故要区分不确定输入。 |
| [TaskSafety.cs:9–21,61–95](https://github.com/pesach/Parachuting/blob/32d11ec829f7fcd6e971f3666e79ac2be6127c64/windows/TaskSafety.cs#L9-L21) | 按 Windows 会话、用户 SID 的命名 EventWaitHandle 作为作用域独占 lease（Preview 不占），避免同 UI thread 的递归 Mutex 漏洞。审批键释放后才重新武装 Drive，防止尾部 Enter/Y 到目标。 |
| [DriveGuard.cs:23–98](https://github.com/pesach/Parachuting/blob/32d11ec829f7fcd6e971f3666e79ac2be6127c64/windows/DriveGuard.cs#L23-L98) | 使用 Raw Input header 识别物理输入活动（不读键内容），人接管时取消后续输入；已经 dispatch 的结果标注未知，重新开始要 fresh view。不是全局键盘录制；HM 可通过自己的 device control event + revoke 状态实现。 |
| [LiveMedia.cs:135–197](https://github.com/pesach/Parachuting/blob/32d11ec829f7fcd6e971f3666e79ac2be6127c64/windows/LiveMedia.cs#L135-L197)、[LiveSession.cs:81–189](https://github.com/pesach/Parachuting/blob/32d11ec829f7fcd6e971f3666e79ac2be6127c64/windows/LiveSession.cs#L81-L189) | **实际已实现本地预览**（屏幕500ms间隔，camera 200ms，加上采集时间），和控制任务互斥；CapturePreview 不更新 reviewed frame。可选变化分析，用户明示选择目的地，至少10s/次，15分钟自动结束，仅一个 pending 分析，画面无显著变化跳过；DescribeFrame 只接受 done，没有执行通路。不是低延迟实时多模态视频控制。锁屏/断开/休眠会终止当前共享（LiveSession.cs:45–59）。旧版 WINDOWS-PARITY.md 对此已不完整。 |
| [windows.py:312–358](https://github.com/pesach/Parachuting/blob/32d11ec829f7fcd6e971f3666e79ac2be6127c64/src/freefall/windows.py#L312-L358) | 真正 Windows MCP 入口仅 `parachuting_run_task(request)`，限制文字/Unicode格式控制、进程内 lock、创建 native review window 人选目标并审批，15分钟超时后关闭并返回文本。不会向外层 CLI 返回图片、原子动作、活动租约或连续状态。因此不能直接拿该 MCP 做 HM 多 CLI 通用设备协议。 |

## 4. 上游测试究竟验证了什么

未运行任何第三方测试、程序或模型。这里只检查测试源码断言与上游报告；不能拿上游跑分宣称本机通过。

- Freefall [e2e_windows.rs:1–39,184–314](https://github.com/walidboulanouar/freefall/blob/97f98bf46f8c0a16b076d06df7ee9cda64954deb/clients/windows/tests/e2e_windows.rs#L184-L314)：真实 Win32 fixture、真实 Rust 后端、真实 Python brain，模型为 script fake，必须 Windows+`FREEFALL_WINDOWS_E2E=1` 才运行。断言 UIA SetValue 与 Invoke 后 fixture 自己报告输入内容；还断言树无密码、帧 owner 只为目标。其它测试449行窗口增长无 redraw 后仍全图，495行多次变化最后帧，542行急停，587行 held input+release，643行后台 text delivery 和 dropped input。Windows CI workflow 对应启用该开关（.github/workflows/ci.yml:139）。这些比只检查 SendInput 返回值更有价值；证明测试确实存在，不证明此次实测。
- Freefall `tests/test_frame_hold_recovery.py:91–376` 明确验收 held 后清旧帧、批准后遇到 hold 不发送动作、只有恢复的新 generation 才可重新观察、取消不输入；`tests/test_stale_element_numbers.py:51–132` 验证重编号、旧 table 不能点错；`tests/test_frame_notifications.py:13–98` 测通知等待而非忙轮询。建议移植为跨 CLI mock + Windows fixture 的验收场景。
- Freefall 发布页 v0.4.0 的 375/412 次、3 false dones 指的是维护者 macOS release candidate 组合门槛，不能等同 Windows、HM、不同 CLI 的成功率。
- Parachuting [tests/windows-desktop.ps1:1–134](https://github.com/pesach/Parachuting/blob/32d11ec829f7fcd6e971f3666e79ac2be6127c64/tests/windows-desktop.ps1#L1-L134) 实际为无 input-dispatch 的 WPF 加载、Credential Manager 合成密钥往返、相同/不同静态图片授权匹配、快捷键拒绝、反隐形 Unicode、规划 worker 可选真实 Codex 对公开 panel export 的答案与按钮坐标回合。它没有整个 real app click/drag E2E，不能拿 smoke 验证等于真人桌面通过。[tests/test_windows_planner.py](https://github.com/pesach/Parachuting/blob/32d11ec829f7fcd6e971f3666e79ac2be6127c64/tests/test_windows_planner.py)：20–62 坐标/模式/非法命令，140–245 结构化 ask、供应商验证、本地回复重试、Python/C# Plan 契约、进度事件。WINDOWS-PARITY.md 只上报早期 Character Map 少量手工输入、multi-step Drive/混合 DPI/新增手势仍未证实；文档中关于未有物理 takeover 的旧表述须以 HEAD 的 DriveGuard 源码为准，且其新能力仍待真实设备验证。
- 两边均没有证明可替代现有 ACP worker 或共享不同 CLI 会话间凭据；引擎兼容性需 HM 端实测，不能拿列了多个模型 API 的 README 当“支持任意 CLI”。

## 5. 对 HarnessMate RFC 的实际变更建议

1. **Windows 后端先比较 Cua Driver vs Freefall native Rust WGC/UIA 的受限 sidecar**。如果要自行实现 Windows backend，Freefall 的 `win/capture.rs`、`frame.rs`、`win/ax.rs` 和 `core/session.rs` 是最具工程价值的参照。Parachuting 的 WPF/PrintWindow 路径只作为兼容 fallback 或交互设计参考；选窗失败应拒绝，不悄悄用全桌面截屏替代。
2. **引擎无关契约**：`open/listTargets/observe/act/stop/close` 按已授权用户 session 暴露；obs 具 window identity、display+物理 bounds、dpi、frameId/seq/generation/capturedAt、image、有限 UIA table；act 结构化动作而非任意代码/命令文本，附 observationId、owner session、operationId、expected target、delivery mode；receipt 区分 not_dispatched/dispatched/unverified/verified，不确定禁止自动重放。
3. **三层隔离**：HM 的 CLI/planner（当前工作会话）、权限/审批和桌面 broker（惟一可信控制权）、Windows 用户会话内 native driver。CLI 后端只收到本 session 可用 tool，禁止跨 task 借用租约/暴露原始 IPC。daemon 若 Session 0，broker 与交互会话 agent 分开，断连/锁屏/休眠/目标变更 revoke。每台用户桌面首版一个输入 lease，所有 CLI/子代理共享仲裁，read-only preview 独立；本地 Stop 与 takeover 优先于待执行队列，释放输入，无隐形远程操作。
4. **首版 UI**：HM 面板选择目标、显示当前授权/模式/执行者/画面、局部目标环（独立 overlay，默认鼠标穿透），状态包含 waiting/observing/awaiting-approval/acting/paused/stopped/unconfirmed。模型是调用者而不是本地 Worker AI；后台动作按能力声明，前台切换须用户允许，预览与截图 token 分离。借鉴 Parachuting 的双场景检查和审批按键释放，不借它整套供应商订阅 UI。
5. **性能优先级**：不推 全量30fps 视频给 CLI。窗口 capture 最新帧共享缓存，独立预览采样、变化触发/动作后强制补帧；语义原子操作优先、必要时送轻量 image+UIA；原图在短期内存，不保留历史敏感录屏；模式/布局/target/generation 变化全部失效。测 capture→encode→model request→first tool→input ack→实际 UI 改变各阶段延迟，P50/P95、实际 bytes/turn、CPU/GPU、取消时延，不能套用竞品数值。
6. **最小真实验收矩阵**（必须日后在授权的测试桌面执行）：Win32 Calculator/Notepad 或 HM 自有 fixture，先截图→语义操作→独立控件值验证；Canvas/浏览器 fallback、UWP、DPI 100/150% 与副屏负坐标、窗口移动/缩放、遮挡、最小化、悬浮层点击穿透、关闭/句柄重用、密码框、管理员窗口拒绝、锁屏/断连、暂停后 fresh generation、物理鼠标接管、连续按键释放、stale approval、双 CLI 并发只能一个 writer、各引擎 ImageContent 真的被模型读取。对不支持图像的 CLI 明确能力降级，不假测。所有 Stop/失败路径断言无额外输入、无未收口 lease、无残留图片/子进程。

最终判断：Freefall 提供了“跨平台原生设备后端+独立脑+模型与MCP桥”的成熟技术参考，其中 Windows Rust 后端在此版本已超越 PrintWindow fork；Parachuting 提供独立 Windows 交互和明确逐步确认、局部比较、一次消费及接管恢复的实用设计。二者皆**不是** Skydive 官方实现；HM 应复用设备技术及交互设计，不复制其 planner/provider 账户体系。此报告仅新增文档，不改插件源码、不安装第三方、不调用用户实际账户。



## 6. 专门讨论：独立 Computer Use 模型（微型 Harness）还是让各 CLI 用 MCP 自己执行？

### 6.1 这不是二选一的底层实现，Freefall 的实际代码已经提供两条控制链

**(A) 专用 executor 模型 / 任务委派**。external client 调用 `freefall_run_task(text, mode, provider, decider)` → bridge → Session.call("run_task") → Session.start()/planning_brain() → Brain 的完整观察、规划、执行、反馈、完成校验循环。上层只需等 task_id 或用 task_status/tasks 查看最终结果；其图片和多轮视觉推理由 worker 的 provider 处理，不要求调用方自己有视觉输入。这也意味着 worker 是第二个会话/模型，承受自己的额度、上下文、故障，需要明确共享哪台桌面、哪个窗口、哪些动作及数据目的地，不能默认把所有截图送给另一个供应商。源码：[server/session.py:1610–1656](https://github.com/walidboulanouar/freefall/blob/97f98bf46f8c0a16b076d06df7ee9cda64954deb/src/freefall/server/session.py#L1610-L1656)，[mcp/__init__.py:172–201](https://github.com/walidboulanouar/freefall/blob/97f98bf46f8c0a16b076d06df7ee9cda64954deb/src/freefall/mcp/__init__.py#L172-L201)。

**(B) 各 CLI 模型亲自操作**。external client 调用 `freefall_observe` → ImageContent/metadata → 当前 CLI 模型推理 → `freefall_act(lines)` → Session.call("act") → Brain.raw()（实际位于 [server/dispatch.py:2262–2341](https://github.com/walidboulanouar/freefall/blob/97f98bf46f8c0a16b076d06df7ee9cda64954deb/src/freefall/server/dispatch.py#L2262-L2341)）→ 相同安全检查、命令发放、receipt 与结束释放；不需要 Freefall planner 再生成动作。raw 仍可能调用安全评分/决策模型，这一点不能说成“完全只用主模型，绝无额外调用”。HM 如选择 deterministic policy + 用户审批则 V1 可以避免第二模型调用。

**(C) 实时会话本身也可委派**。Freefall 的 `live/agent.py:1018–1073` 批量 act 与会话 raw 共用权限/动作锁；`tool_task(op="delegate")`（[1137–1179](https://github.com/walidboulanouar/freefall/blob/97f98bf46f8c0a16b076d06df7ee9cda64954deb/src/freefall/live/agent.py#L1137-L1179)）让独立慢规划任务执行并回传状态。Session.start 中区分用户、外部/模型任务；外部 Live/MCP 忙时拒绝，而不是让第二 agent 抢同一设备。取消/状态分发同一执行链，避免两个模型发生控制冲突。这是“一个操作面、多个可选调用方式”，而非各自另造一套截图和点击。

**Parachuting** 选择了限制更强的 A：上层调用 `parachuting_run_task(request)`，由独立 Windows panel/Planner 选模型逐步完成，MCP 只把人工审核窗口打开并返回文字结果。它不直接提供 B 型 observe/act；虽然仓库仍存在父项目通用 MCP/Python 模块，真实 Windows packaged MCP 入口是 windows.py:323–358，不能用文件存在冒充连通。其按动作重复启动 CLI 的开销和人工审批是当前实现选择，不是独立模型架构的必然成本。

### 6.2 两种产品模式的工程取舍

| 维度 | 独立 Computer Use worker | 主 CLI 通过 MCP 直接执行 |
|---|---|---|
| 用户体验 | 最接近 Skydive 专项操作器，主 CLI 可继续 coding，派单后用户仍见一条专用操作任务；可选快视觉模型 | 当前 CLI 一步一步看图/点按钮，代码→启动软件→实机 QA 之间上下文不断，不需向子模型解释整个项目 |
| 视觉能力 | 主 CLI 不必支持图像；只要能发布任务/收结果。worker 需要能稳定看图、工具调用、遵守输出约束 | 每个主 CLI 必须实测能接收 MCP ImageContent 或已批准的原生 image message；无图像时可明确仅语义/UIA操作 |
| 延迟 | 有额外一次派发开销，但多步任务可由 worker 优化观察、保留上下文、用更快视觉模型；若每轮新启 CLI，则启动额外耗时 | 不需派发，仅当前会话推理+MCP；高推理 coding 模型每次点击都重新思考，长项目上下文/视觉 token 可能昂贵 |
| 成本与隐私 | 另一个模型有独立额度和数据目的地，须由用户明确选择；只向 parent 回结果/必要证据 | 无新增模型默认成本，图片直接交当前 CLI 提供商，但其 coding context 可能把截图留很久 |
| 技术债 | 若自造微型 Harness，需要维护模型 API、流式协议、conversation/state、输出解析、重试、权限、监控；许多已在 HM 中实现 | 统一动作协议后功能少；但各 CLI 的 capability/image 传递/工具权限、挂载和结果适配是主要工作 |
| 任务控制 | 任务级 timeout/cancel/progress 易做，短上下文、单独桌面 lease，主 CLI 只看有结构证据的结果 | 单步 tool receipt 易验证；主 CLI 掉线时不可孤儿执行，跨多轮租约需续期、撤销和明确 resume |
| 安全 | worker 和 parent 之间的委派来源必须真实保留并继承权限上限；禁止模型自己扩权或更换数据目的地 | MCP 不可把 raw 权限给引擎；主模型看到的窗口内容有注入风险，实际执行 broker 做同样审批和边界检查 |

### 6.3 我的选型：共享 MCP 执行底座，默认可委派的专用 Computer Use 会话，而不是另建一个模型体系

HM 与 Freefall/Parachuting 的根本不同：它已经是多 CLI Harness、已有跨 CLI subagent 编排，所以从零编写第二个 planner/provider/认证/任务调度器是重复维护。建议首版**两条调用模式都使用一个底座**，但实现先后有优先级：
- **先打通基础层**：`ComputerUseBroker + DesktopBackend + 权限/租约/强制 Stop`，在 HM plugin MCP 露出少量原子 `observe/act/status/close`，完成截图+元素+映射和真实输入验证。这一层与执行模型无关，不需要 API key，也不会主动购买/启动外部模型。可先选一个已有支持图像的真实 CLI 做直连验收。这是 V1 基础能力，即便以后专用模型很强也不应删除。
- **正式产品的专用模式**：在 HM 配置选择一个“Computer Use 执行者”（已有 Codex/Claude/Gemini/AGY 等可验证支持该工具链的 CLI 会话/worker，具体是否可用以各 adapter 能力为准）。协调者通过现有 orchestrator 发布 `computer task`，以原任务+授权目标和约束启动专用执行会话；worker 使用**同一 MCP**，申请同一桌面 lease；协调者等待/中断/收状态和视觉证据，而不是再逐步批准派发所有动作。可让用户专门选低延迟、低成本视觉模型，或更强模型处理复杂 UI。用户授予目标之外不动作，不继承上层全盘文件/终端授权；这里的 desktop task isolation 不能以是否建 Git worktree 代替。
- **保留直接模式**：例如 coding agent 正在修 GUI，使用当前会话直接截图、点测试应用、根据结果修代码，避免发给另一个模型丢失任务上下文。若已有引擎图像传递不成立，可以只允许受限语义动作或提示可批准另一个视觉 worker；不要称所有引擎都已支持。若使用多步专用模式，主 CLI 不再拥有桌面 write lease；所有 stop/cancel、人接管都由同一个 broker 终止。
- **后续真的需要微型 Harness 时**：可把独立的高效视觉 API/streaming loop 做成新增执行者 adapter（类似 Freefall 的 planner），而非电脑插件核心；有明确授权的 provider、模型能力与额度时才使用，加入相同设备权限与任务监控。到这一阶段可做媒体速率、流式输出、领域提示词、专门 grounded decider 等优化，不影响其它 CLI 自己使用设备。

选择默认策略可设「直接执行 / 交给 Computer Use 执行者」并允许每次任务选；不把模型名硬编码。文字首版不必解决 Live 音视频，只需先让用户可像 Skydive 一样看见实际屏幕及步骤、可暂停、可接管、可终止。

**如何证明选择合理**：采用相同 Win32 fixture、相同授权窗、相同审批规则、相同真实任务（例如填字段并验证、计算器复杂多步、HM 自身 GUI 验收），测 1-step 与 10-step，分别对直接主 CLI、已有专用 CLI worker 统计成功率/误点/虚报完成、请求数、图像 bytes/token、任务首动作/全程 P50/P95、人工介入次数、任务派发到 lease 的开销。另用不支持图片的主 CLI 实测高层发布任务是否仍可完成。两条路按实际量化结果决定默认，而不是仅靠 Freefall 跑分推测；不把用户所有真实屏幕上传给新模型测试，不跑未经同意的账户任务。
