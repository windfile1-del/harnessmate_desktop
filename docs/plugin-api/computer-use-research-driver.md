# Cua Driver 原生 Windows Runtime 源码深度调研

## 结论与证据基线

本报告针对 Cua Driver 的真实实现，而非根据产品演示推断。上游：[trycua/cua @ b6ba963e225edbff3525157a084c76a0d3cd31a2](https://github.com/trycua/cua/tree/b6ba963e225edbff3525157a084c76a0d3cd31a2)（2026-12-29 10:37 UTC），实际浅克隆且稀疏检出 libs/cua-driver（约 35 MB）。未安装依赖、未运行上游程序；所列 Windows 真实应用测试是读其源码发现的可执行测试，不能称为本次通过。下文 Cua 路径均相对 `libs/cua-driver/rust/crates/`，Windows 实现记为 W=platform-windows/src，跨平台核心 K=cua-driver-core/src，CLI/服务 D=cua-driver/src，E=cua-driver-e2e/tests。

HM 对照版本为云端 feat/computer-use-skydive 的基线 [8fa39e89](https://github.com/windfile1-del/harnessmate_desktop/tree/8fa39e89e44717f39250bf5e42c8349ac13f20dd)，公开桌面项目 0.6.2。现有内置电脑插件非空壳：已有用户选窗、C# WindowAgent、UIA 控件、截图、指针/边框/HUD、F8 停止、授权、MCP 附图与有限文本续轮。首版应以增量加强为主。最大的上游借鉴价值不是完整替换窗口助手，而是 **分层捕获与坐标契约、明确的可达性和动作交付结果、按窗口/应用能力选择执行路线、已观察状态绑定，以及行为式验收方法**。

### 三个产品边界必须先定

1. 本地实时桌面控制 ≠ 隔离远程电脑。Cua 有真正背景操作路线，但每种应用类型支持程度不一，其代理光标并不意味着所有底层操作不动系统指针/焦点。HM 首版可让真人与 AI 轮流控制；逐步加入不抢焦点的语义控件操作；不得把全桌面任意键鼠动作宣传成安全并行。
2. 截图可见 ≠ 能操作。WGC 可以读到被遮挡窗口，却不能保证对其像素位置注入会命中目标；语义调用、后台消息、前台物理输入三者不能互相冒充。
3. Cua 是宽能力的通用自动化层；HM 对接多个受用户许可的 CLI，引擎不能取得任意应用启动、全屏读取、剪贴板、权限更改。HM 现有批准、会话代次及物理设备控制权应是额外强约束，不由外部 driver 自己决定。

## 1. 真实代码调用链

- 跨平台抽象：`K/os/mod.rs:73` 定义 Os trait。Windows `W/os/mod.rs:108-250` 实现快照、窗口列表、捕获、动作服务，native 捕获返回 WindowShot/RawCapture/Extent；`K/engine/observe/window.rs:178-290,358-506,559-664` 编排身份核查、有界观察、Tree walk、截图、图像交付和几何。
- MCP/CLI：`D/main.rs:402-447` 证实默认提供 packed apps/computer surface；embedded、legacy、text-only 改用单独工具表。直接运行或经代理路由到守护进程。不是由 MCP 单独实现 Windows 输入。Windows named pipe 仅用于把命令交给拥有 GUI 的 runtime。
- Action：`K/wire/dispatch.rs:155-231` 验参数、拒绝控制授权进程自身、解析目标、把桌面/窗口坐标映射后再解码类型化操作；`K/engine/act.rs:28-86` 封装 prepare/aim/show/deliver；`W/os/click.rs:53-62,109-164,181-240` 负责正确定位、语义点击或分路线交付。应学习服务端统一分派 + 可测试 OS adapter，不让各 CLI 各自实现 SendInput。

HM 建议保留插件间契约：`session.interaction.internal`、`interaction.windows.v1`、session-scoped model tools、`hm_computer_use`、现有 NativeWindow 适配。把内部实现拆成 ObservationStore / TargetVerifier / CaptureBackend / ActionRouter / Lease & Handoff / Native helper；无需向每一个 CLI 注入独立 MCP Server，更不能绕开已有审批体系。Windows 同时只有一个物理输入 lease，语义能力是否可并行另设策略。

## 2. 截图不是一个 API：上游多路捕获和故障处理

[固定源码 capture.rs](https://github.com/trycua/cua/blob/b6ba963e225edbff3525157a084c76a0d3cd31a2/libs/cua-driver/rust/crates/platform-windows/src/capture.rs#L526-L595)

真实决策分支（由 host 依据目标和捕获结果选择，不由模型猜）：

- 普通窗口：`W/capture.rs:1193-1318` GetWindowRect + PrintWindow(PW_RENDERFULLCONTENT)，失败从窗口 DC BitBlt，读取 BGRA 后校验实际扫描行数、做裁边和黑帧判断；黑帧转 compositor 路线。非 layered 主要路径报错后还有 WGC -> 屏幕区域最后回退（526-595）。
- DirectComposition/XAML/WinUI3/UWP：1134-1169 优先 WGC，其失败尝试可见屏幕区域，再考虑旧 GDI；Layered 窗口 529-554 明确跳过可能导致宿主进程崩溃的 PrintWindow，先 WGC。
- 全屏 flip-model 图形窗口：1112-1123 先尝试 DXGI desktop duplication，因为 DWM 的旧合成面可能冻结在上一帧；`W/dxgi_duplication.rs:79-172,281-307` 仅在目标覆盖单个输出屏幕且满足覆盖关系的范围工作，不能普遍等同于目标 HWND 截图。多屏跨界明确拒绝。
- WGC：`W/wgc.rs:63-108,257-285` 有 HWND capture item、D3D11/WinRT capture pool/FrameArrived、1500ms 等待；`W/capture.rs:293-309` 硬件失败再次试 WARP 软件实现，两者失败有可诊断原因。上游 live WGC 还单独维护 surface 并检查 HWND/PID（`W/wgc/live.rs:40-100`）；无需每次动作都维持视频录制，HM 可按需获取模型帧并对本地预览限帧。
- 最小化：1088-1110 拒绝，不把 (-32000,-32000) 的极小黑图当截图；黑帧判断 180-222 对 GDI 使用采样 99.5% 全黑、对 WGC 检查尺寸与完全 RGB 黑，避免将稀疏亮字的深色 UI 当失效。1199-1205/1294-1306 缓存曾黑帧且 compositor 成功的窗口身份和尺寸，失效后回落正常探测。
- 屏幕裁切隐私：312-395 采样内角/中心判断遮挡，497-508 对普通窗口观察拒返回含遮挡者的屏幕裁片，513-524 点击靶图也拒。WGC 尺寸不合格/窗口 resize race 直接拒绝（253-291）；`W/os/observe.rs:109-131` 将尺寸和 crop 归一到 Extent::At，尺寸不匹配为 Unmatched。

**对应 HM 的立即缺口与修法。** WindowAgent.cs 现有 BoundsOfTarget() 267-273 用客户区、Snapshot() 304-379 用客户区大小 bitmap + PrintWindow flags=3，API 成功时就发 JPEG；不能确保现代应用捕获或像素原点，且当前窗口边框/标题栏/客户区等坐标语义不能混用。保留原始客户区协议兼容，新增 captureSource、nativePhysicalRect、encodedSize、cropOffset、displayScale、frameId、captureFailureReason；整个捕获与映射统一物理像素。首版优先把现有 GDI 纠正为整窗或裁切后的精确客户区，接 WGC GPU/WARP fallback；对真正黑图只给软失败/刷新提示，不从黑色推断是空 UI。首版不自动取整桌面兜底；屏幕裁切绝不能因五点遮挡采样为真而当作敏感像素零泄漏的证明。不默认取消 OS 捕获可见提示：上游 wgc.rs:243-247 的特定视觉行为不适合用户共享桌面授权产品。

## 3. UIA 控件树与动作映射：截图和语义两条腿

[UIA walk 真实代码](https://github.com/trycua/cua/blob/b6ba963e225edbff3525157a084c76a0d3cd31a2/libs/cua-driver/rust/crates/platform-windows/src/uia/mod.rs#L384-L445)

`W/uia/mod.rs:64-66,394-445,462-529,534-603,676-760,853-878,988-1018`：UIA 有缓存请求的 traversal（nav.rs/UIA cache），树深和元素总量上限 25/5000、预算和不完整标记。根 ElementFromHandleBuildCache 最多三次重试（40ms），单节点失败不毁掉整棵树；当 UWP/CoreWindow 的根拿不到控件时，用原生窗口祖先成员关系筛选 desktop roots，而非把整个同进程桌面树给模型。对 layered/noactivate/toolwindow 与 SAL（LibreOffice）走 MSAA，因 UIA provider 有挂死/崩溃与角色退化问题；其按钮/选项可用动作由控件属性和 pattern 声明决定。密码 value 明确删减，但并非保证截图不含敏感数据。`W/os/observe.rs:75-104` 把 tree completeness、MSAA、occluded/minimized 传给 core。Chromium 全遮挡后会停止更新的情况由 `K/wire/observe.rs:164` 标出，不能按旧树 blindly 执行。

`W/uia/snapshot.rs:11-142,224-270` 保留真正的 UIA/MSAA 对象、bounds、control type、是否 web content、是否在最小化时读取，保存/释放参考对象；不能在 snapshot 中只留坐标后用 hit-test 替换先前元素。UIA COM 生命期、运行在恰当 apartment 以及阻塞隔离很重要（`W/lib.rs:190-219` MTA 生命周期，`W/uia/snapshot_uaf_repro.rs` 有专门 UAF 回归源码）。HM 的 .NET 4.x 助手不必照搬 Rust raw COM 指针；可在单一长寿命辅助线程中缓存受约束的 AutomationElement 或重新核对同一完整 RuntimeId+控件属性，持有不透明短时 token，撤权/新快照时清表。对密码焦点、读取失败、禁用/消失元素拒绝，而不是尝试无目标键盘输入。上游允许授权 owner 的 dialog/tooltips 加入其树；HM 首版继续单 HWND，新增弹窗后提示人工选择或单独授权。

## 4. 截图 token 与控件 token 必须明确身份和有效期

[Capture registry](https://github.com/trycua/cua/blob/b6ba963e225edbff3525157a084c76a0d3cd31a2/libs/cua-driver/rust/crates/cua-driver-core/src/capture_registry.rs#L840-L900)

`K/capture_registry.rs:384-394` 限制 32 captures、64 MiB 总压缩图、图像尺寸和 60s TTL；443-461 在图像注册时绑定真实目标、native/delivered 尺寸、映射、sessionId/sessionGeneration；727-789 在存储前检查 PNG header/长度/变换/上限，并淘汰历史；840-900 用同一锁 admission 检查绑定、目标和当前 native action dimensions，检查整条动作路径合法后才消费 capture ID。错误点不会消耗 token。这意味着 resize 后旧帧失败可复现，而不是仅靠提示词要求先截图。上游对 PNG 的 capture_id 路线与普通坐标不同，JPEG 不 mint id（`K/wire/desktop.rs:547-556,1196`），所以不能把它宣传为所有点击都强制 token。此外 `K/observations.rs:861-923` 完整 element token 可指向另一 session 曾发布的活快照，底层策略仍另外核验权限；HM 不应直接复刻该语义，必须显式限定为相同 session、lease generation、target、owner、runtime epoch 和 TTL。裸行号重新读之后拒（不能把旧第 11 项误点击成新第 11 项）。

HM 规划：新 `snapshot` 返回 screen-local → target physical mapping + opaque FrameRef、ElementRef；强制对模型坐标动作使用有效 FrameRef 或拒绝，按 session 内存存有限图像，不落磁盘。每次用户接管/换窗/失焦/窗口几何改动/锁屏/权限撤销/daemon restart 使 FrameRef 和 ElementRef 失效；单纯尺寸相同并不说明画面未变，还须在故障前后做目标身份、焦点、可点击位置的验证。TypeScript service 不能仅在发送 pipe request 前检查权限；原生 helper 在实际调用前再次检查，返回动作状态和已执行数。禁止自动重试结果不确定的写入或点击。现有 batch 1-12 步可以保留给同一目标内明确低风险动作（如 click→type），每一个可能改变布局或产生外部影响的操作要求重新观察，不能消费同一 captureId 后无条件批跑余下坐标。

## 5. 背景输入真实路线：哪些可以不动真实指针，哪些仍无法做

[Windows input dispatch](https://github.com/trycua/cua/blob/b6ba963e225edbff3525157a084c76a0d3cd31a2/libs/cua-driver/rust/crates/platform-windows/src/os/click.rs#L437-L603)

上游区别：
- 语义 click：`W/os/click.rs:437-518,624-656` 依据 ControlType 和 pattern 选择 Invoke/Toggle/Select/ExpandCollapse（具体优先级在 uia/click.rs:196-250）。后台坐标可先定位窗口 UIA subtree 里包含该点且可调用的控件；Chromium 的 Invoke 可能返回 S_OK 但不触发 DOM，不能把 COM 成功当效果。Invoke 打开模态框可能长期不返回；worker 有 deadline、保留对象生命周期，并记录尝试过的可能已发生效果的路线。HM 不应在 uncertain 后再用另一条路线盲点一次。
- 真 HWND 后台消息：`W/os/click.rs:546-603` 简单单次 Chromium 左键可走 posted message；Win32 的适合控件也可 post；WinUI3、WPF、Tk、Chromium 等按动作、窗口类型分别判断，不能统一套 PostMessage。`W/input/delivery.rs:22-99,138-242` 显式识别易 silent drop 的事件，条件不达标拒绝而非宣称成功。后台修饰键不支持时拒绝。
- 目标引导的 pen/touch 注入：`W/input/inject.rs:365-415,449-472,740-760` 路线是独立于 SendInput 的 targeted pointer facility，仍需目标真实可见、点匹配/未遮挡、虚拟桌面边界合法；不是“后台任何窗口均能点”。不上来移植复杂系统输入层，也不尝试干预应用焦点防护。上游某些抑制焦点/激活处理、跨虚拟桌面处理，不宜未经实际兼容验收迁入 HM。
- 真实 foreground input：`W/foreground_hit.rs:128-249` 依据点命中、窗口根、PID、同 PID owner 链、菜单/桌面例外给出受控拒绝；`W/input/keyboard.rs:794-858,875-941` 处理部分插入、Unicode、目标队列等问题。HM 当前 RequireUserIdle 只检查按下的特定键，FocusTarget() 会尝试抢回焦点；首版应该在用户切窗/移动或按键时立即 pause，恢复必须由真人显式触发。SendInput 是全局输入流，不可能仅靠事前检查做到零竞争风险；以最小动作、双向确认、发现异常立即停止，不在背景模式偷偷升级为真实鼠标。
- 文字：`W/os/text.rs:43-55,75-118,143-160` 先按语义/实际输入模式分路；UIA ValuePattern/Win32 编辑值不等于触发 InputEvent。终端可能吞 Unicode，某些 XAML/渲染器/WPF 后台字符消息会静默丢失，代码直接返回不可用。HM 对中文、emoji、换行、目标编辑控件应做可观察的完整值回读；type_text vs set_value 两个动作契约分开。不使用系统剪贴板替代任意文本输入（隐私和抢占问题）。
- 效果：`W/os/value.rs:130-235` 将 set value 的已读回、已接收/未证实状态区分开。不能用“点击工具成功”代表付款、发布、删除等业务成功。

建议 MVP 专注两类：已验证 UIA Invoke/Toggle/Select/ExpandCollapse/Value 的语义路由（read-back），以及用户显式交还后的前台坐标输入（no refocus/foreground hit）。后续在实际 fixture 验收后针对 Win32/Chromium 增加后台事件路线。不采用“模拟真人/降低风控”目的，不做 UAC/锁屏/密码及安全桌面接管。没有可靠语义目标或截图被保护时直接提示真人处理，不反复试其他输入。

## 6. 原生宿主、IPC、授权、UI overlay

- Windows Session 0 非交互桌面：`W/diagnostics.rs:97-107,268-304,408-424` 真实判断 session 0/window station/desktop attach；`W/launch_uwp.rs:100-106,356-367` 因服务会话调用 UWP activation 会挂住而拒绝。主界面托管 GUI helper 在当前登录用户交互 session 下启动，无管理员权限、无凭据转移。HM 的云端 Linux 只能跑协议测试，不能模拟成 Windows 已完成。
- Named pipe：`D/serve/listener/windows.rs:42-74,91-145` 建立仅当事 Windows 账户的 ACL，否则 fail-closed，首实例锁防竞争；接入后从真实 client PID 取 SID 验证，embedded host 再验 PID，不是仅信任客户端发来的 sessionId。`K/ipc/windows.rs:54-140,169-201` 有 read/write deadline 和连接错误处理；测试覆盖超时后续回复和服务端不读写等路径（211-391）。HM 已有 daemon child stdio 可先复用；若支持独立 desktop broker，再引入当前用户 ACL 的 named pipe + daemon 认证、parent PID/epoch、session lease、request ID 限时去重。禁止新增匿名 HTTP 的通用输入接口。
- 权限：`K/restrictions.rs:166-195,223-250,306-374` driver/session policies 交集，未知工具非默认许可；manifest 和标准/限定权限模式。有 expiry/idle，`D/serve/grants.rs:138-162,163-205` grant management 要求 fresh connection、embedded mode 要 host-authenticated connection，并能 revoke session/grant/all。然而其 Windows/macOS 本地授权方式不能概括为 HM 的逐次审批，不能将“OS 同账户”当“用户本次允许操作该窗口”。HM 源码 `core.session-model-tools.ts:159-211` 已创建一次性窗口授权，`provider.ts:189-213,335-390` 已有 session 代次和执行前复判；`session-runtime-default/index.ts:1740-1752,2488-2500` 排除只读委派。建议保留，并扩展原生所有动作源的 TTL 和 ownership，尤其 nativeOwned 可独立于侧栏心跳，须测试失焦/停/换会话立即取消。引擎不可自己批准或增加 grant、变更安全档。
- Overlay：`W/overlay/layered.rs:381,430-449,480-489` layered/click-through/noactivate，按需排除自身覆盖层对截图的污染，有 z-order 管理。HM 的原生边框/HUD/光标已采用类似样式。增强可见接管状态、授权目标标识、暂停/急停和真实动作结果。不要持续回显模型完整思考、敏感参数或截图；动作光标无输入的展示路线要与真实系统指针区分。

## 7. 测试源码中值得照搬的验收思路（本次只读，未运行）

| 源码位置 | 测的实际效果 | HM 验收建议 |
|---|---|---|
| W/capture.rs:1560-1745、W/capture_scale.rs:60-132 | 负数原点显示器、裁切范围、物理 DPI、无效尺寸、黑图与稀疏亮内容、WGC 和 DWM 原点一致；不是只看图片生成 | 125%/150% 左右副屏、运行时 resize；客户区/标题栏/缩放图的像素点击不偏移 |
| K/capture_registry.rs:1785,1849,1920,1972,2047,2127,2163 | 新旧 session/runtime、过期/错误窗口、目标更换/尺寸变化/越界、非法点不消费、撤权/世代推进 | fake native 严格断言未触发执行，真实 native 再验证没有错误点击 |
| E/harness_winui3_test.rs:443-498（标记 ignore，Windows 真实驱动专用） | 真 WinUI3 fixture 写入含中文/emoji，校验独立 state JSON 的目标文本准确，另一个输入框保持为空 | HM 建独立 fixture 状态 oracle；不是只看界面截图或工具返回成功 |
| E/harness_winui3_test.rs:598-674 | 后台弹窗读取 marker；checkbox 走 Toggle 并观察 agreed=True | 增量的 UIA 模式逐控件测试，失败不隐瞒，弹出新顶层窗口需要 HM 授权 |
| E/installed_app_notepad_windows_test.rs:47-104,147-194 | 真 Notepad 输入、保存后读取实际文件；后台键组合拒绝时不能误打裸键 | Notepad 长中文+emoji → test temp 保存读回；压制失败的额外按键 |
| E/agent_cursor_windows_test.rs:275-329,370-381 | agent cursor hover 不泄漏输入，断言 Focus/ZOrder/Cursor/NoLeakedInput 四个真实桌面 oracle | 目标后台时让另一个安全“真人”fixture 在前台，确认其键盘/点击记录不变，指针/焦点/z-order 未动；真实手动接管中止 |
| E/desktop_scope_windows_test.rs:105-213 与 E/menu_hotkey_windows_test.rs:179-191 | 真屏幕 dimensions、click/wheel、修饰键释放与后台菜单实际消息 | 全桌面是后续功能，首版仅重用其 oracle 验证目标合法性。F8/Alt-Tab/撤权/replay/CLI 崩溃需 HM 专用场景 |

额外增加上游无法替 HM 覆盖的测试：
- Codex、AGY、至少一个其他真实引擎，从同一授权模式完成同一 Windows fixture；给模型随机绘制、UIA 不含此信息的画布靶标，只有实际读图才能知道正确位置。逐个记录原生 MCP 工具注册、image MIME 触达模型、上下文重连、取消以及 text-only 无视觉降级；将 UIA-only/视觉/真后台分别标注，不能以 CLI 名录假定能力。
- 具有密码字段、敏感通知、覆盖窗口的专用模拟；截图及日志不能泄漏字段。非授权窗口命中、旧帧、重复 requestId、工具断流、两个子代理争控制权必须验证没有未经授权的输入实际发生。
- 真机验收操作明示授权与手动接管优先，禁止在日常窗口自动施测。

## 8. 可移植性评估与最小落地路径

**不需照搬整个 Rust monorepo。** 源码 MIT 根许可证、Rust workspace SPDX MIT；直接复用代码需保留版权和许可证；附加 perception 等扩展涉及独立许可与依赖，勿默认捆绑。上游实际是跨 OS rust core + 平台 crates + MCP live/SDK/测试体系，HM 当前 TypeScript + .NET Framework native helper。深度移植大幅扩大构建/原生兼容范围，当前建议原生架构先保持。Cua native runtime 可作为未来可选 backend，但必须锁定工具白名单/transport 进程权限/目标绑定，审计 provider 不暴露额外启动/全桌面/剪贴板权；不是把上游全套工具加入 CLI。若希望适配未来 Linux/macOS，可把 Observation/Lease/ActionDelivery 接口平台无关，Windows 实现先落地，不强制立即实现三个 OS。

优先级：
1. **P0 契约与安全**：现有工具面升级 frame/element references、物理坐标、真实执行 receipt、错误分类、lease/user handoff。兼容同名原生 MCP，增加 feature manifest/capability test。UI 与授权路由保留。先用合成 runtime 严格验证跨会话和取消。
2. **P1 Windows 真实观察与语义动作**：采集窗口身份/几何/截图来源；PrintWindow 与 WGC 路线，GPU 及 WARP；保守遮挡/密码拒绝；UIA 缓存/可执行控件 token、明确失败。Win32/WPF/WinUI3/Electron 等 fixture 验证。首版仅允许用户明确选定的单窗口，默认不抢焦点、不多 agent 共享真实键鼠。
3. **P2 Skydive 体验**：HUD 支持暂停/交还/停止、工作阶段、目标指示和本地预览；输入仍通过既有 session。前端状态与 broker/Windows helper 同步；用户活动、窗口改变即失效。独立安装包与内置 WindowAgent 当前是不同实现，先完成内置，不宣称所有版本同步。
4. **P3 更复杂后台能力**：按真实应用/动作表开放有可靠效果验证的后台模式；实现 bounded drag、双击等语义清楚的功能。真实设备的单操作者 lease 仍适用。跨窗/全桌面、多设备远程为独立授权能力，语音不在首版需要范围。

**首版理想交付**不是“复刻 Cua 全部 35MB 源码”，而是将 HM 已有组件从一套简单截图+动作接口提升为可观测、可接管、可跨引擎验证的本机操作系统。实现前/后必须区分：上游源码证据、HM 本地合成测试、Windows 真机应用效果、真实 CLI 视觉输入测试。

## 9. 上层执行者的技术路线决策：专用微型 Harness CLI，还是直接 MCP？

**推荐混合架构，但设备操作层只实现一次。** 首版直接原生 MCP 是最省成本的基础路线；同时将“专用 Computer Operator”定义为可选任务级调用方式，而不是另起一套桌面控制、模型身份、CLI 运行时和权限体系。

上游实际证据：Cua 的 CLI 同一程序可直接/代理运行同一个 GUI driver，MCP 可按需提供 packed 或单独工具（D/main.rs:402-447）；它只解决观察、权限审计与动作，工具执行者可以是任意外部 harness。HM 已有三条实现基础：session-native MCP 现成路由（plugin-mcp.ts:540-628）、非 MCP 的完整 JSON 标记回复循环（interaction/text-tools.ts:26-41,44-95，最多20次，**只将 text 送回，不是视觉降级也能看图**）、跨 CLI 作业编排（plugin-mcp.ts:276-298,1095-1122；orchestrator-service.ts:312-385,539-543）。原有 worker 创建、模型选择、取消、权限上限、通知回传均可重用。

| 路线 | 适用 | 好处 | 代价与风险 |
|---|---|---|---|
| A. 各 CLI 原生 MCP，主模型自己看图、点控件、验证 | 模型有视觉，适配器实测支持 MCP image；开发过程自然需要 GUI | 少一层转派、上下文连续、无需额外账户；沿用已有调度 | 模型视觉能力、图像传输、MCP tool calling 质量不一；视觉请求昂贵；部分模型拒/忽略图片 |
| B. 独立 Computer Operator 作为视觉执行者，其他 CLI 只提交任务/查询/取消 | 非视觉/纯文本 CLI、不支持 MCP、主模型弱 GUI grounding、长 GUI 工作、多引擎统一 UX | 主任务不塞图像，也不必懂坐标；选一个经过认证的视觉模型集中操作、隔离 GUI context/预算 | 多一次 agent 任务、异步协作/回传复杂；单模型评分/费用更集中；用户数据进入另一模型前需用户知情批准 |
| C. 两种入口共用设备服务（推荐） | HM 的多引擎特色 | 用户可自行指定自动、当前模型、专用 Operator；对现有强模型保留直接工具路径，弱模型可委派 | 开发两个上层桥接，但设备、审批、输入、截图、状态机、验收是一套，不会重复建设 |

建议一套应用过程：用户在 HarnessMate 电脑操作页授予单设备/目标窗口控制权。前台任务选择 mode=direct/operator/auto，auto 只依据实际引擎 capability probe、用户指定/已同意的执行模型、任务是否需要视觉而选择，绝不在后台默默改供应商或多发一份敏感截图。直接模式令当前会话获得 `hm_computer_use`；专用模式令父会话获得 `hm_computer_task_submit/status/cancel`（目标/任务约束、operatorId、时间/步骤预算和状态摘要；不公开 HWND raw 指针、frame 内容或任意动作字符串作为任务执行权限）。Operator 是独立可观察 session，获得同一个设备服务中特定目标范围的 lease；它可由任一已验证有图像/MCP的 CLI 引擎驱动，也可未来增一个独立纯工具视觉 executor。后者如果没有 shell/文件需求、用户明确选 API 模型，会更容易实现严格的工具沙箱，但不宜首版直接造一套账号/聊天/认证系统。

关键区别：不能将现有 `hm_delegate_task` 的 worktree_write/shared_write 当作电脑控制授权。原始 read_only 子代理明确不能获得模型工具租约；改为写目录模式以便点击 GUI 等于混淆工作区和设备许可。应新增 device_task purpose/隔离标签，复用调度、状态板、续轮/取消/结果同步，单独申请用户授权且继承来源任务限制，不申请文件写权限、不让授权父/子同时拥有真实鼠标。普通 CLI worker 是否能严格关闭其 shell/其他系统工具取决于驱动沙箱实测；做不到时 UI 明示只隔离 HM 插件能力，不能称为强制设备沙箱。需要严格只读文件而又可写设备的任务，如果底层 CLI 无法提供这种组合限制，改用明确支持纯工具权限的 Operator，不能降低用户权限。

回传与恢复：结果包含 taskId、最终任务状态、动作是否送达与验证证据、需要人工的状态、可选脱敏摘要；模型不能按自身语言宣布“业务成功”代替验证。当前模型走 native MCP 时也使用相同 action receipt。任务取消使底层 lease 同步撤销，迟到回执归档但不能继续执行；用户抢占立即 pause，任何 Operator 不得自动重新夺焦；任务完成释放 device lease 后父 CLI 才能重新申请。对任务级操作支持模型驻留/续轮，但被暂停后不得继续积累待执行点击。UI 清楚标注：正在操作的引擎、当前设备/窗口、当前操作状态，暂停、交还、停止均绑定这一真实任务。

因此推荐实现顺序是：统一设备层契约 + 现有 direct MCP；做真实 CLI 的 image/取消测试；把 Operator 当现有编排器的新任务类别接入；最后按实际策略补纯 API/CLI 的专用可选后端。不是把 Cua Driver 当“单独模型”、不是要求所有 CLI 都有视觉、也不是让两个 Agent 共同争抢物理桌面。
