# HarnessMate 云端源代码二轮基线、性能边界与可测实验

基线 `8fa39e89e44717f39250bf5e42c8349ac13f20dd`，实际浅克隆分支 `feat/computer-use-skydive`。仅阅读，不运行第三方软件或真实桌面。如下为源代码观测，区别实测行为与建议。下文路径相对项目根。

## A. 现有实现从面板到原生窗口的真实链路

1. `plugins/bundled/hm.plugin.computer-use/harnessmate-plugin.json` 提供 `interaction.windows.v1` 和 host-private `session.interaction.internal`，in-process，插槽 inspector.tabs。 `packages/web/src/plugins/interaction/panel.tsx:23–145` 选窗、切换、停止、撤销；poll 380ms Windows/230ms Web 是**状态/动作轮询**，不是 380ms 屏幕采集帧率。Windows 侧栏没有持续视频画面。无需重写现有插槽、会话和主题。
2. `packages/daemon/src/plugins/interaction/tools.ts:50–145` 由插件 host 找服务、返回可用描述符，核验会话状态、引擎/授权代次，动态调用时申请授权并等待 window ready。原有服务应扩展而不是绕过。
3. `packages/daemon/src/plugins/plugin-mcp.ts:540–628` MCP 发现与调用、同一 lease 的 text+JPEG content blocks。普通 CLI 走 `interaction/text-tools.ts:26–95`，完整回复的随机轮标记、至多20次，结果只有文字，后续再调用同一原生 CLI；不是视觉模型。
4. `interaction/provider.ts:121–135,189–225,332–394` 已有单实例活动面板、原生/普通连接的不同期限、逐步校验、stop；最多12个动作可合并并在尾部截图。单次 15s/复杂最高60s 的预算与 stdio bridge 8s 不一致，授权链更长，待实际可取消性夹具。
5. `bundled-entries/hm.plugin.computer-use.ts:24–112` spawn Windows Agent；stdin/stdout 为 JSON lines，只有一个 pending resolver，状态/HUD 和动作在同一管道，状态每秒推一次。新增持续预览不可简单向这个单 pending RPC 插入截图：设计独立预览 producer 和消费者，使控制/撤权不被大帧阻塞。
6. `WindowAgent.cs:304–379` 每次截图都分配完整 Windows 客户区 Bitmap，PrintWindow 同步抓取后才裁剪 JPEG（局部请求减少编码输出但不消除整幅采集）；≤20M 像素，JPEG <4,000,000 B 才返回，base64，UIA BFS 在同一观察函数中最多700 visited/优先控件90个。无帧 ID / captureTime / 可回指 UIA nodeId。截图失败可能没有图片，控件提取失败仍可返回像素；不能把空图、文字存在当作视觉成功。
7. `WindowAgent.cs:381–469` 现有检查前台/窗口身份/遮挡/鼠标位置和窗口几何，输入前检查部分按键；FocusTarget 尝试主动抢焦。真正用户接管不仅看按键是否按下，还要区分人工事件与本程序输入、捕获刷新与重授权。此处不要先承诺后台隔离，操作必须继续受现有权限控制。
8. `WindowAgent.cs:474–505` 180ms overlay 布局计时器（不是捕获），stdin 经 BeginInvoke 进入 WinForms UI 线程；单独 F8 检查线程与15分钟时限。同步 PrintWindow/UIA 工作会与 UI 线程互相影响，这是代码结构上的确定性事实；实际卡顿量/窗口类型需要 Windows 实测。

源代码固定链接：[WindowAgent](https://github.com/windfile1-del/harnessmate_desktop/blob/8fa39e89e44717f39250bf5e42c8349ac13f20dd/packages/daemon/src/plugins/interaction/WindowAgent.cs) · [provider](https://github.com/windfile1-del/harnessmate_desktop/blob/8fa39e89e44717f39250bf5e42c8349ac13f20dd/packages/daemon/src/plugins/interaction/provider.ts) · [MCP bridge](https://github.com/windfile1-del/harnessmate_desktop/blob/8fa39e89e44717f39250bf5e42c8349ac13f20dd/packages/daemon/src/plugins/plugin-mcp.ts) · [现有测试](https://github.com/windfile1-del/harnessmate_desktop/blob/8fa39e89e44717f39250bf5e42c8349ac13f20dd/packages/daemon/tests/interaction.test.ts)。

## B. 性能上的真正增量，不增加额外推理模型

- **已有 batch 不应重做**：provider.ts:375–385 在动作后按180ms间隔最多四次重新采样；图像稳定判断用 JPEG 字节串相等，文本模式用 JSON 文本相等。动画、光标闪烁会让稳定条件不满足，四次仍返回 stable=false；这不是窗口目标业务状态已完成。推荐把“目标状态变化”“画面活动”“模型请求帧”三个信号区分，允许限定 region 的变更摘要/语义条件，过程稳定结果只作信息，不自行触发未授权动作。
- **采集消费者解耦**：两个模型推理回合之间的预览画面持续更新，在用户许可范围内设备只保留最新帧和有界少量前后对照。不对每一帧发起 CLI 请求，不把相同图片长期积累进模型上下文，也不发送屏幕外的画面。模型请求的每一帧带 seq、monotonic captureTime、目标矩形、crop/DPI 和 geometry generation。用户侧预览图标注模型最近收到的帧序号。
- **图像压缩/大小**：base64 大约膨胀 1/3；实际代码 JPEG 上限接近4MB意味着约5.33MB 的字符串内容（未计 JSON）。半尺寸预览不降低所需点击精度，模型如需细节请求可读 ROI；通过缩放/裁剪逆映射回原客户区坐标，不直接点击缩略图坐标。是否增加 PNG/WebP 或共享纹理应取决于实际延迟、模型格式及兼容性测量。保留定向截图与像素语义校验。
- **帧保鲜不是动作正确性证明**：即便消息发送帧很新，模型思考数秒后 UI 也可能变化；执行时仍需重新确认窗口 generation、目标/语义状态与授权。观测和动作各自 ID 化，未明执行结果先读状态，再决定重试。

### 纯逻辑背压夹具（实际运行 Python，非 Windows/真实 CLI 跑分）

固定理想离散采样：10 秒、10 Hz 捕获、2 Hz 消费，无处理延迟。FIFO 消费每一帧：尾部堆积80帧，平均观察年龄3.8秒，最老7.6秒。保留最新帧：仅1帧，理想同时采样年龄0 ms，错相73ms采样最大年龄73ms（实际还会受采集、传输、CPU 调度影响）。测试仅说明为什么**绝对不要把高速采集帧 FIFO 排队给慢推理端**；不是声称加了 latest-only 就能到 Skydive 速度。

尺寸算术检查：307,200B JPEG→409,600B base64；1,048,576→1,398,104；3,999,999→5,333,332。均为假设输入大小的计算，不是测得实际截图压缩率。实际 Windows 测量应拆 capture_ms、UIA_ms、encode_ms、bridge_ms、model_wait_ms、dispatch_ms、app_state_wait_ms、frame_age_at_action；采 60 次同一合成窗并分静止/动画/遮挡/DPI。报告 p50/p95、误点击/拒绝次数、CPU/RAM、每任务模型图像数和字节，保证功能正确优先。

## C. 回归与测试阶段

当前 interaction.test.ts 已有真实 registerPanel + fake WindowAgent、单步/批次/撤权、模拟 fake timer 的长批次；另一个测试启用真实插件和 daemon，但替换 createSession，交互流程为 web-use。不能用它保证 Windows 真实动作和模型视觉。
建议增量验证：在不更改业务代码研究阶段，仅源检与纯逻辑夹具；开发阶段采用同一自制目标窗口，在 Windows 测试机核实真实 capture 和动作；CLI 真实视觉用只有屏幕像素包含随机方块符号的夹具；保留独立正常对照、锁屏/遮挡、焦点变更、迟到的审批、动作超时未知与重复 ID。Linux CI 做确定性协议/状态机、UI 和 NativeWindow mock，不能充当 Windows 运行验收。

**证据限制**：本研究没有运行 Windows helper，未装依赖或使用用户模型，只在云端实际读取固定源码和运行自制 Python 逻辑演算。
