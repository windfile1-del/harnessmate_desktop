# Computer Use 深度源码调研：UFO、OSWorld、Anthropic Computer Use Demo

调研时间：2026-12-29。本报告为 HarnessMate Computer Use RFC 的补充，聚焦在 Windows 桌面视觉、语义感知、实时预览与 CLI 回合、动作执行与重观察、安全及可重复测试。**以源码而非宣传页面为依据。** 未运行第三方程序、未登录、未部署；下文描述的是固定源码版本中看到的实现，不是运行实测或兼容性承诺。

## 1. 对标范围与版本

在云端通过 Git shallow/sparse checkout 获取代码，逐函数查看，引用固定提交（各仓库许可证也已读）。没有使用私有 Skydive 源码或协议。

| 上游及版本 | 许可证 | 适合作为参考的部分 |
| --- | --- | --- |
| [Microsoft UFO](https://github.com/microsoft/UFO/tree/eae3c0a8d168c47cb10df0652e293e092eda1078) · `eae3c0a8d168c47cb10df0652e293e092eda1078` · 2026-10-14 | MIT | Windows UIA/视觉混合感知、MCP 数据与动作端点、动作审核 |
| [OSWorld](https://github.com/xlang-ai/OSWorld/tree/d8fa07996d58e6d0b88932502716d91b6feb3f6a) · `d8fa07996d58e6d0b88932502716d91b6feb3f6a` · 2026-12-27 | Apache-2.0 | VM/真实桌面截图、动作结果、评估及不重放 |
| [Anthropic Computer Use Demo](https://github.com/anthropics/anthropic-quickstarts/tree/9089c6a3c9cee90dcc882aacad5a7b79589d890d/computer-use-demo) · `9089c6a3c9cee90dcc882aacad5a7b79589d890d` · 2026-12-17 | MIT | 实时旁观与模型回合分离、截图缩放和高分辨率局部观察、工具历史修复 |

参考 OpenAI [Skydive 发布/技术说明](https://openai.com/index/meet-skydive/#how-we-built-this)、[使用说明](https://help.openai.com/en/articles/20001745-using-skydive-on-mac-and-windows)、[公开系统卡 §10](https://deploymentsafety.openai.com/gpt-6-1-terra/skydive)。Skydive 公开描述的是模型在操作时依然能连续看到桌面视频；其专门优化推理和计算机连接软件，并在操作前同步审核。Windows 已于 12 月 18 日上线。官方未在这些资料中公开底层捕获、视频传输、分辨率、FPS 或可直接接入第三方桌面代理的 Skydive SDK。已公开的 [Responses Computer use drivers](https://developers.openai.com/api/docs/guides/tools-computer-use-sdk-drivers) 是另一套接口，不可将它说成 Skydive 的同款流式推理。

以上三套独立开源实现均能证明 GUI 动作与观察的工程可行性；没有证据表明任何一套使用 Skydive 原实现或有同等连续视觉模型速度。本报告不重复其他分工负责的 Freefall、Parachuting、Cua。

## 2. Microsoft UFO：Windows 上真正的混合感知和代理动作接口

### 2.1 实际端到端执行

[AppAgentProcessor._setup_strategies，86–111](https://github.com/microsoft/UFO/blob/eae3c0a8d168c47cb10df0652e293e092eda1078/ufo/agents/processors/app_agent_processor.py#L86-L111)：明确四阶段，顺序为截图/检测、LLM、动作、记忆。模型与 Windows 操作机由 command dispatcher 对接；这是可以跨进程提供给不同 harness 的参考，不需要把 Windows 逻辑写进模型适配器。

[app_agent_processing_strategy.py，97–170、195–246](https://github.com/microsoft/UFO/blob/eae3c0a8d168c47cb10df0652e293e092eda1078/ufo/agents/processors/strategies/app_agent_processing_strategy.py#L97-L170)：当前窗口截图是主观测，按配置额外采集桌面和 UI 树，再取窗口信息；生成路径和截图 URL、当前 session_step。[_capture_app_screenshot](https://github.com/microsoft/UFO/blob/eae3c0a8d168c47cb10df0652e293e092eda1078/ufo/agents/processors/strategies/app_agent_processing_strategy.py#L195-L246) 通过工具请求图片、保存图片，出错可能返回占位。[_collect_image_strings，955–997](https://github.com/microsoft/UFO/blob/eae3c0a8d168c47cb10df0652e293e092eda1078/ufo/agents/processors/strategies/app_agent_processing_strategy.py#L955-L997) 可拼接当前原图、编号图，并按配置加入上次图像；[LLM 决策，906–948](https://github.com/microsoft/UFO/blob/eae3c0a8d168c47cb10df0652e293e092eda1078/ufo/agents/processors/strategies/app_agent_processing_strategy.py#L906-L948) 创建上下文提示后等待完整响应，解析动作再执行。同步 LLM 请求被移入线程执行器，避免阻塞 WebSocket 心跳，而不是屏幕视频持续进模型（[1221–1269](https://github.com/microsoft/UFO/blob/eae3c0a8d168c47cb10df0652e293e092eda1078/ufo/agents/processors/strategies/app_agent_processing_strategy.py#L1221-L1269)）。

注意：标记为“after action execution”的所选控件标注截图是在原 clean_screenshot_path 上画目标，**并非动作之后重新捕获的画面**（[1439–1450](https://github.com/microsoft/UFO/blob/eae3c0a8d168c47cb10df0652e293e092eda1078/ufo/agents/processors/strategies/app_agent_processing_strategy.py#L1439-L1450)）。下一次 CONTINUE 状态进入新 process 才启动新一轮截图（[app_agent_state.py 186–201](https://github.com/microsoft/UFO/blob/eae3c0a8d168c47cb10df0652e293e092eda1078/ufo/agents/states/app_agent_state.py#L186-L201)）。HarnessMate 必须区别点击目标标注、输入派发成功、画面已改变和任务真正完成。

### 2.2 视觉 + UIA，比单纯图像/单纯 UIA 更稳妥

[inspector.py 206–310、324–331](https://github.com/microsoft/UFO/blob/eae3c0a8d168c47cb10df0652e293e092eda1078/ufo/automator/ui_control/inspector.py#L206-L310)：使用 UI Automation COM 的 FindAllBuildCache 获取后代控件，按过滤条件查询并批量缓存类型、名称、矩形；最多遍历 500 个结果。实际是按语义获取目标，不是屏幕 OCR 唯一来源，可避免每元素数次 COM 跨进程调用。缓存控件的矩形/名称提高速度但也会陈旧。

[AppControlInfoStrategy.execute 475–568](https://github.com/microsoft/UFO/blob/eae3c0a8d168c47cb10df0652e293e092eda1078/ufo/agents/processors/strategies/app_agent_processing_strategy.py#L475-L568)：
1. UIA 路线通过 MCP `get_app_window_controls_target_info` 得到控件 ID、属性、边框。
2. 可选 OmniParser 对截图做视觉控件检测；实际进入 [628–658](https://github.com/microsoft/UFO/blob/eae3c0a8d168c47cb10df0652e293e092eda1078/ufo/agents/processors/strategies/app_agent_processing_strategy.py#L628-L658) screen_parsing，传入检测阈值和 OCR 配置。它不是不可缺少的模型服务。
3. [合并实现 660–709](https://github.com/microsoft/UFO/blob/eae3c0a8d168c47cb10df0652e293e092eda1078/ufo/agents/processors/strategies/app_agent_processing_strategy.py#L660-L709) 与 [screenshot.py 1317–1344](https://github.com/microsoft/UFO/blob/eae3c0a8d168c47cb10df0652e293e092eda1078/ufo/automator/ui_control/screenshot.py#L1317-L1344)：保留 UIA 目标，按几何 IoU 重叠过滤视觉目标，再为新增视觉目标赋 ID 并同步客户端。
4. 生成编号截图、结构化控件列表，模型可通过 ID 点击而不是每次估计像素坐标。

HM 取法：UIA 数据与视觉图像/局部放大是并列感知能力。UIA 足够时优先稳定的语义目标；自绘、画布、游戏、无障碍树欠缺时用真实视觉/grounding。普通首版提供可见/可交互过滤、窗口级按需查询、目标编号和高分辨率局部图即可，不必把 OmniParser 服务及其模型运行依赖加入默认安装。不能只按 IoU 消除语义不同的重叠目标。语义结果要携带 frameId/window epoch，不许把过期的数字 ID 当跨帧唯一标识。

### 2.3 截图和输入：值得借鉴的部分、不能照搬的部分

[screenshot.py ControlPhotographer.capture 82–133](https://github.com/microsoft/UFO/blob/eae3c0a8d168c47cb10df0652e293e092eda1078/ufo/automator/ui_control/screenshot.py#L82-L133) ：pywinauto.capture_as_image → PrintWindow → 全桌面降级。[DesktopPhotographer.capture 302–332](https://github.com/microsoft/UFO/blob/eae3c0a8d168c47cb10df0652e293e092eda1078/ufo/automator/ui_control/screenshot.py#L302-L332) ：Pillow ImageGrab（指定全屏/主屏）→ 主屏 → Win32 → 1×1 占位。MCP [capture_window_screenshot 811–854](https://github.com/microsoft/UFO/blob/eae3c0a8d168c47cb10df0652e293e092eda1078/ufo/client/mcp/local_servers/ui_mcp_server.py#L811-L854) 也会在窗口失败时退为主桌面图。

不能照搬：窗口授权不是桌面授权；上游静默扩大采集范围且将数据回给调用端，存在范围泄露与坐标参考系变化。HM 必须把实际捕获范围/窗口与请求对应；窗口失败返回 CAPTURE_UNAVAILABLE，申请新范围时才启用桌面。占位图不能作为可执行画面。后台窗口 PrintWindow 与用户实时可见画面亦不是同一语义。

[ui_mcp_server.py 773–808](https://github.com/microsoft/UFO/blob/eae3c0a8d168c47cb10df0652e293e092eda1078/ufo/client/mcp/local_servers/ui_mcp_server.py#L773-L808) 每次控件枚举更新一个字典，以 1..N 编号；[click_input、coordinate click 285–361](https://github.com/microsoft/UFO/blob/eae3c0a8d168c47cb10df0652e293e092eda1078/ufo/client/mcp/local_servers/ui_mcp_server.py#L285-L361) 两条路径均调用动作执行器。前者输入 ID + name，后者输入窗口相对分数坐标。[ActionExecutor 28–41、100–133](https://github.com/microsoft/UFO/blob/eae3c0a8d168c47cb10df0652e293e092eda1078/ufo/automator/action_execution.py#L85-L133) 核查已有控件是否 enabled/visible，绑定窗口和控件，调用命令。最终 [controller.py 98–171](https://github.com/microsoft/UFO/blob/eae3c0a8d168c47cb10df0652e293e092eda1078/ufo/automator/ui_control/controller.py#L98-L171) 选择 UIA click/click_input 或根据窗口位置转为绝对坐标、聚焦、pyautogui.click/drag。

三个静态风险：
- _verify_id 会检查名称是否匹配，但是 click_input 在 312–326 行**先执行再给出 name mismatch 警告**。HM 必须先拒绝 ID/name/runtimeId/矩形不一致。
- coordinate click 先变换坐标再聚焦窗口，焦点或窗口布局可能改变。HM 需在驱动最终输入前校验坐标 epoch 和焦点，不能根据旧截图抢焦点后盲点。
- drag 手动 keyDown/拖动/keyUp 未以 finally 包住组合动作；异常/终止可能让修饰键卡住。HM 驱动要主动维护自身按键状态并释放，不依赖模型恢复。

### 2.4 确认与中断

[AppActionExecutionStrategy.execute 1349–1422](https://github.com/microsoft/UFO/blob/eae3c0a8d168c47cb10df0652e293e092eda1078/ufo/agents/processors/strategies/app_agent_processing_strategy.py#L1349-L1422)：当启用 SAFE_GUARD 且一项动作状态为 CONFIRM，将整个动作批次和目标深复制，保存 pending；无用户确认不执行；批准/拒绝都先消费并清空，确保 dispatch 失败或取消后不再重放；拒绝记录 SKIPPED。取消路径显式禁止重试（[1472–1480](https://github.com/microsoft/UFO/blob/eae3c0a8d168c47cb10df0652e293e092eda1078/ufo/agents/processors/strategies/app_agent_processing_strategy.py#L1472-L1480)）。这给 HM 提供可用的审核冻结/消费一次设计。

但这里由模型标记 CONFIRM 才触发该门，不足以称为独立风险检查，[AppAgentProcessor.resume 133–165](https://github.com/microsoft/UFO/blob/eae3c0a8d168c47cb10df0652e293e092eda1078/ufo/agents/processors/app_agent_processor.py#L133-L165) 明确不重新截图和推理。HM 要用独立本地授权策略、审批绑定具体动作+目标+有效期，若确认期间对象变化必须新观察、取消旧审批。用户确认也不能允许动作超出原会话授权范围。

[tests/test_app_agent_confirmation.py 139–325](https://github.com/microsoft/UFO/blob/eae3c0a8d168c47cb10df0652e293e092eda1078/tests/test_app_agent_confirmation.py#L139-L325) 可读到这些回归：确认前无 dispatch；批准只执行保存的动作一次；拒绝不派发；无决定不能 resume；失败和取消不重放；用快照而不是后来模型响应。这些测试已核源码，未在本次运行。

## 3. OSWorld：动作之后的真实观测、可复现环境与独立评分

### 3.1 环境/模型/执行分开

[desktop_env.py reset 466–535、_get_obs 537–545](https://github.com/xlang-ai/OSWorld/blob/d8fa07996d58e6d0b88932502716d91b6feb3f6a/desktop_env/desktop_env.py#L466-L545) 按任务条件初始化，任务或设置导致环境被修改后，从 VM 快照还原；观察返回截图、可选 a11y 树及终端、instruction。截图、a11y 是两个取数调用，非原子同一时刻的屏幕状态，需要在 HM 标明采集时间/版本差异。

[DesktopEnv.step 616–663](https://github.com/xlang-ai/OSWorld/blob/d8fa07996d58e6d0b88932502716d91b6feb3f6a/desktop_env/desktop_env.py#L616-L663) 支持 computer_13 结构化命令与 pyautogui 等代码形式；执行动作、等待 pause（默认 2 秒）、重新调用 _get_obs。WAIT/FAIL/DONE 走明确状态。通用 runner [lib_run_single.py 15–75](https://github.com/xlang-ai/OSWorld/blob/d8fa07996d58e6d0b88932502716d91b6feb3f6a/lib_run_single.py#L15-L75) 展示 agent.predict → 多动作逐个 env.step → 记录动作时间和后置截图 → 下一轮 predict；一批动作即使逐动作获取截图也通常不会在每个动作后重新推理。录像前后另行启动/停止。不要把离线视频记录或 runner 每步 PNG 当作实时视频推理。

[mm_agents/agent.py 72–126](https://github.com/xlang-ai/OSWorld/blob/d8fa07996d58e6d0b88932502716d91b6feb3f6a/mm_agents/agent.py#L72-L126) 把 a11y XML 转为含控件名、类型、框位置等的表，或将控件编号标在截图上；[428–526](https://github.com/xlang-ai/OSWorld/blob/d8fa07996d58e6d0b88932502716d91b6feb3f6a/mm_agents/agent.py#L428-L526) 根据 observation_type 传图、图+树、纯树、SoM；[533–564](https://github.com/xlang-ai/OSWorld/blob/d8fa07996d58e6d0b88932502716d91b6feb3f6a/mm_agents/agent.py#L533-L564) 才调用 LLM、解析动作。纯文本 CLI 的 UIA/OCR 桥有明确参考，但不可将其标为同时看图或持续看图。

### 3.2 Windows 截图的实际代码/录像独立路径

[server/main.py capture_screen_with_cursor 306–339](https://github.com/xlang-ai/OSWorld/blob/d8fa07996d58e6d0b88932502716d91b6feb3f6a/desktop_env/server/main.py#L306-L339)：每个 HTTP 请求独立 BytesIO，Windows 用 ImageGrab.grab(include_layered_windows=True) 加 Win32 光标位置和热点/DPI 比例合成，Linux 用 Xcursor + pyautogui，macOS 用临时目录 + screencapture；均返回 PNG。该 Windows DPI 处理是特定实现，不证明任意多屏/负坐标/异 DPI 正确。每个请求独立缓冲比共用 screenshot.png 文件更稳妥。

[server/main.py get_accessibility_tree 989–1048](https://github.com/xlang-ai/OSWorld/blob/d8fa07996d58e6d0b88932502716d91b6feb3f6a/desktop_env/server/main.py#L989-L1048) Windows 是 pywinauto 的 UIA Desktop，Linux AT-SPI，macOS AX/Quartz，服务端返回 XML；Windows/Linux 遍历窗口使用线程池。跨平台语义驱动可以统一结构，但 Tree ID/权限/截断必须独立。

[server/main.py 1621–1663](https://github.com/xlang-ai/OSWorld/blob/d8fa07996d58e6d0b88932502716d91b6feb3f6a/desktop_env/server/main.py#L1621-L1663) Windows ffmpeg gdigrab 30fps、Linux x11grab 编码保存 MP4，结束后下载视频；[screen_recording.py 55–187](https://github.com/xlang-ai/OSWorld/blob/d8fa07996d58e6d0b88932502716d91b6feb3f6a/desktop_env/server/screen_recording.py#L55-L187) 锁保护单个录制进程，独立文件/日志，停止时等待、优雅退出/终止等多阶段收口。它可作为调试录像生命周期参考，但默认存全屏视频违反 HM 应优先采用的最小数据保存策略，且不等于 Skydive、不是模型视频输入。

### 3.3 不重放及输入卡住

[controllers/python.py 208–264](https://github.com/xlang-ai/OSWorld/blob/d8fa07996d58e6d0b88932502716d91b6feb3f6a/desktop_env/controllers/python.py#L208-L264) 截图 GET 检验图像响应并限次重试、失败返回 None；a11y 较慢时有独立超时。更重要的是 [execute_python_command 328–369 / release_stranded_input 371–406](https://github.com/xlang-ai/OSWorld/blob/d8fa07996d58e6d0b88932502716d91b6feb3f6a/desktop_env/controllers/python.py#L328-L406)：实际输入用 POST /execute，禁止 HTTP redirect，只有能证明请求没有送达才重试；HTTP 错误、读超时、可能已执行的断线不再重试，同时尽力释放残留按键。源码注释承认可能原命令仍运行，按键释放仅 best-effort 且不取消原命令；Linux XTEST 清理不能保证在 Windows 生效。

HM 应将原子动作状态明确为 not_started / dispatching / applied / unknown / rejected；失联不是失败后可自动重试，必须让新观测或持久化动作 ACK 决定下一步。先停止/收口本地输入发送者，再释放本 worker 自己持有的按键/鼠标按钮，不能释放用户的输入；锁定不确定态直到重新安全观察。不要按照 VM 评测实践开放裸 /execute、shell、代码字符串给桌面模型。

[tests/test_command_no_replay_http.py 158–171](https://github.com/xlang-ai/OSWorld/blob/d8fa07996d58e6d0b88932502716d91b6feb3f6a/tests/test_command_no_replay_http.py#L158-L171) 已有针对副作用后 HTTP 500、连接断开、坏响应、重定向、读超时不重放回归；[tests/test_guest_screenshots.py 42–133](https://github.com/xlang-ai/OSWorld/blob/d8fa07996d58e6d0b88932502716d91b6feb3f6a/tests/test_guest_screenshots.py#L42-L133) 覆盖并发截图不串图、macOS 私有临时路径、Windows 光标 GDI 资源异常时释放、截图有限重试。

### 3.4 任务评估不能只靠模型汇报

[DesktopEnv.evaluate 665–750](https://github.com/xlang-ai/OSWorld/blob/d8fa07996d58e6d0b88932502716d91b6feb3f6a/desktop_env/desktop_env.py#L665-L750) 在任务完成后按任务定义检索真实状态并计算指标。FAIL 与由于测试步数耗尽的 forced_max_steps 不可混淆；无解任务如有 guard，还验证环境未被破坏。评分依据独立 getter/metric，既可多个指标 AND/OR，也可读取单个真实输出。这个理念非常适合 HM 做验收夹具：打开 Notepad 写双语文本→检查文件实际字节；Calc 工作表→读实际单元格；禁止操作场景→验证测试文件未被删除。不能仅以模型文字「已完成」或屏幕显示成功评分。

## 4. Anthropic Computer Use Demo：连续旁观与模型回合是两条通路

### 4.1 实时预览并不需要实时模型

[image/index.html 30–41](https://github.com/anthropics/anthropic-quickstarts/blob/9089c6a3c9cee90dcc882aacad5a7b79589d890d/computer-use-demo/image/index.html#L30-L41) 把聊天 iframe 与 noVNC iframe 并排，VNC URL 明确 `view_only=1&autoconnect=1&resize=scale`。
- [image/x11vnc_startup.sh 4–10](https://github.com/anthropics/anthropic-quickstarts/blob/9089c6a3c9cee90dcc882aacad5a7b79589d890d/computer-use-demo/image/x11vnc_startup.sh#L4-L10) X11 VNC 把桌面供给用户端。
- [image/novnc_startup.sh 4–9](https://github.com/anthropics/anthropic-quickstarts/blob/9089c6a3c9cee90dcc882aacad5a7b79589d890d/computer-use-demo/image/novnc_startup.sh#L4-L9) 通过 noVNC WebSocket 代理供 Web UI。
- 以上通路与模型使用的 BaseComputerTool.screenshot 是独立实现。Demo 的 noVNC 默认只读，非宿主机鼠标优先级或用户抢占协议；VNC 启动无密码等仅供该参考环境使用，不能发布到用户真实网络。

所以 HM 首版完全可以提供连续低延迟本地预览和可见指针、圈注，而模型仍通过 MCP 回合使用最新的有版本关键帧。独立前端进度可能在 CLI 等待模型时流畅；要透明显示最后一次模型实际观察的时间和 frame ID。用户能看实时桌面，不代表模型一直在看；低延迟推理另设能力及指标。

### 4.2 截图 / 缩放 / 精细观察

[computer.py BaseComputerTool.screenshot、_capture、shell、scale_coordinates 220–302](https://github.com/anthropics/anthropic-quickstarts/blob/9089c6a3c9cee90dcc882aacad5a7b79589d890d/computer-use-demo/computer_use_demo/tools/computer.py#L220-L302)：Linux gnome-screenshot 或 scrot，唯一 UUID 文件，按目标尺寸缩放，再发送 base64；普通动作之后默认固定 2s 等待再回传截图。输入坐标在 model screenshot 坐标系和物理像素之间转换。缩放不是屏幕压缩的同义词，缩放之后的小字往往需要另一张图。
[zoom 475–509](https://github.com/anthropics/anthropic-quickstarts/blob/9089c6a3c9cee90dcc882aacad5a7b79589d890d/computer-use-demo/computer_use_demo/tools/computer.py#L475-L509) 先将 region 从模型图坐标反变换到真实屏幕像素，重新取物理分辨率截图，裁切，再按比例放大到模型图尺寸；finally 删除 raw/zoom 两张临时图。**zoom 图不是新的交互坐标系**，模型仍须使用原全图坐标执行。

可借鉴为 HM 的 full-frame + ROI 高分辨率两档；必须在 ROI 返回 crop origin/scale 与 frameId，并防止新采集 ROI 后老全图已变。该 demo 的 scale_coordinates API 边界实际检查的是 physical width/height 而非缩小后的 screenshot size，测试只覆盖明显越界（[tests/tools/computer_test.py 65–128](https://github.com/anthropics/anthropic-quickstarts/blob/9089c6a3c9cee90dcc882aacad5a7b79589d890d/computer-use-demo/tests/tools/computer_test.py#L65-L128)），HM 应严格拒绝任何落在模型坐标系外的点。旋转屏、负原点、多显示器、125%/150% DPI、切换分辨率/窗口类情况需专项测试。

普通 screenshot 不是 zoom 的清理路径：`/tmp/outputs` 下 UUID 文件在 screenshot 返回时未删除。HM 默认不落盘（内存短期帧环），可选诊断录制设置限额/TTL，关会话或禁用插件清理自己的文件；避免用户之前 D 盘临时文件越积越多。

### 4.3 实际模型运行方式、中断与失败处理

[loop.py sampling_loop 88–241](https://github.com/anthropics/anthropic-quickstarts/blob/9089c6a3c9cee90dcc882aacad5a7b79589d890d/computer-use-demo/computer_use_demo/loop.py#L88-L241) 支持三种 API provider，通过完整模型响应解析 tool_use，串行执行，回传包含图像/text/error 的 tool_result。20260801 computer toolset member 调用在首个 member error 后跳过后续 member；[loop_test.py 156–245](https://github.com/anthropics/anthropic-quickstarts/blob/9089c6a3c9cee90dcc882aacad5a7b79589d890d/computer-use-demo/tests/loop_test.py#L156-L245) mock 明确只有前两个工具执行，第三个未运行。有同一回合多动作，但模型并未在其中每个动作之间看视频并重新决策。旧版/非 member 工具不受同一分支保护，不能笼统宣称“任意 tool error 都会 halt”。

[loop.py 118–146、244–291](https://github.com/anthropics/anthropic-quickstarts/blob/9089c6a3c9cee90dcc882aacad5a7b79589d890d/computer-use-demo/computer_use_demo/loop.py#L244-L291) 可分块丢弃旧图像，降低历史负担，同时保留工具结果结构；在 Anthropic provider 开启显式 prompt caching 时该 demo 禁用图像截断。这说明不同后端缓存、图像保留策略必须由适配器真实控制，不能统一假设成本或隐私保留规则。

[streamlit.py 420–500](https://github.com/anthropics/anthropic-quickstarts/blob/9089c6a3c9cee90dcc882aacad5a7b79589d890d/computer-use-demo/computer_use_demo/streamlit.py#L420-L500) 用户新输入时，如果上回合 in_sampling_loop 仍标记为真，生成中断工具结果和用户打断文本，保持 tool_use_id/toolset_name 对应；[测试 61–100](https://github.com/anthropics/anthropic-quickstarts/blob/9089c6a3c9cee90dcc882aacad5a7b79589d890d/computer-use-demo/tests/streamlit_test.py#L61-L100) 证明消息修复。该函数不执行 OS 层抢占、取消命令或回滚已经发生的输入。HM 需要同时实现对话层中断和驱动层可靠停止，不可仅调用 CLI interrupt 或在界面呈现已停止。

## 5. HarnessMate 架构落点及开发顺序（由上述源码归纳）

### 5.1 三条通路

| 数据流 | 首版必须做 | 后续增强 |
| --- | --- | --- |
| 本地桌面 → UI | 本地用户可见预览、焦点窗口、圈注、操作指示、停止 | 独立高频捕获/预览节流、增量纹理/编码 |
| 屏幕/窗口/UIA → 模型 | 有授权的最新关键帧 + 结构数据；纯文本只接收有限可靠语义；必要时高细节 ROI | 有 **公开且实际可用** 视频流接口的模型才开启连续视觉 |
| 模型动作 → host 驱动 | 结构化、验证后排队、动作回执、再观察；独立授权/互斥/中断 | 低风险有约束动作组、事件式稳定判定；不可将批量点击伪装成持续视频决策 |

同一设备仅一个可写桌面 lease，不是一个 CLI 一个鼠标。独立后台 CLI 子代理可并行规划，但要经过同一驱动审批和互斥队列。指导模式可提供截图/UIA/圈注，不允许真实输入；本地预览层不获得模型的执行授权。暂停、停止、切引擎、人工抢占均作废旧 lease epoch，清空排队动作、拒绝延迟到达的工具调用，显式恢复并新观察。Stop 的 ACK 必须来自执行层已经没有新输入的状态，不能由 UI 或 CLI 提前单方宣告。系统级权限提升、锁屏、安全桌面或目标退出时应明确失败关闭；不能用无关截图占位继续。

### 5.2 推荐对象和动作语义（示意，非正式代码）

- Observation：`sessionId, leaseEpoch, frameId, capturedAt, scope, windowIdentity, displayTopologyRevision, imageWidth/Height, physicalBounds, imageToPhysicalTransform, uiTreeRevision, cursor? , provenance`。屏幕帧与 UI 树独立记录时间，超时/窗口变化/目标不符则不更新可执行 frame。纯文本模式不返回假图像能力。
- Action：`actionId, sessionId, leaseEpoch, basedOnFrameId, targetWindow, elementId? / coordinate?, kind, parameters`。键盘焦点、滚动/拖拽/输入文本都必须在最终驱动执行前检查，不能信任模型自报安全。持键/鼠标动作具有时限与 finally 清理。
- ActionReceipt：已请求、派发、执行回执、后置 observation id、是否观察到变化；结果不明确时保留 unknown，不重放。模型不能将 command returned 当做 task succeeded。
- UIA + 图像：若控件 ID 在本轮字典有效且仍同一元素，可用语义定位；否则先取得新观测；视觉只能在本模型实际拿到的 frame/ROI 参考系内执行。指导注释绘制到独立 overlay 并在捕获中排除，避免标记再次成为识别对象。
- 动作组：同一稳定界面上的短文本输入/预先审核的低风险原子组可以合并；首项失败、焦点漂移、明显屏幕变化、用户接管或危险动作时立即终止剩余。每次发新指令必须知道模型看见的实际 frame。敏感操作审核绑定参数与目标，界面变化后重新观察，不因批准过一个旧 ID 而静默点击新控件。
- 延迟优化先读数据：截图捕获异步化、仅保存最新帧（不为追赶 FPS 无限排队）；帧差/窗口变化/事件确定新状态、限定最大 settle 等待。测量 input→capture、capture→adapter、模型请求→首动作、批准→实际执行、Stop→最后输入、整体任务时间；把用户等待、应用渲染、模型思考分别计量。上游常见固定 2 秒等待用于保守评测，非本项目实时目标。此为 HM 设计提议，不是声称 Skydive 的内部实现。

### 5.3 验收用例矩阵

用户不需要额外购买或登录第三方服务做本地第一阶段验收，可先用测试夹具/mock CLI，之后分别用真实已有引擎验证端到端能力。不要运行外部仓库自带脚本，不必照搬 OSWorld VM。

| 用例 | 必须观察到的事实 |
| --- | --- |
| 纯图像操作、UIA 文本操作、混合观察三路径 | 结果真实读取；状态声明区分三种能力 |
| 用固定 GUI 夹具打开/编辑/保存中文或英文内容 | 独立检查文件字节，而非相信模型成功话术 |
| 模型收到相同 frame 的重复请求 | actionId 幂等记录，重复只读回执 |
| 假设输入已发生，模拟响应丢失/超时/连接断开 | 不重放动作；下一步新观测；unknown 可见 |
| 100/125/150% DPI，负原点副屏、屏幕热插拔、ROI | 坐标正确；frame/拓扑改变拒绝旧点 |
| 控件改名/重排、点击目标消失、窗口被其他应用覆盖 | 阻断旧 ID/旧坐标；重新观察；未在错误应用内输入 |
| 窗口截图授权，捕获黑屏/占位/失败 | 不偷偷扩大到桌面；无可用图即不允许视觉点击 |
| 审批过程中焦点变化、UI 更新、用户拒绝 | 冻结的审批不可复用，派发次数符合预期 |
| Ctrl 拖动中 Stop、用户动鼠标中断、CLI 状态迟到 | queue 归零，失效 lease 调用被拒，worker 持键释放，实际 OS 端不再注入输入 |
| 两个本地 CLI 同时请求写入桌面 | 只一方有效 lease，等待方不得抢焦点 |
| 人工 Stop 后再发指令/换引擎恢复 | 旧动作不能续跑，必须新 frame 和明确授权 |
| 请求/结束任务、禁用插件、进程异常退出 | 帧缓冲与临时文件清理、无多余后台采集/输入 |
| 独立计时连续 UI 预览与模型观察 | 记录帧率/丢帧、模型已见 frame/time、观察→动作延迟、任务评分独立；不宣称 10× |
| 外部网页/应用内的诱导文字让代理偏离目标 | 作为不可信 UI 数据；不扩大权限，不代用户提交/分享，记录拒绝原因 |

## 6. 结论

这轮源码调查改变了三个关键技术选择：第一，**观测层应从初期就有 Windows UIA + 截图/ROI 双通路**，不是硬上视觉模型，也不是仅靠 UIA；第二，**“能实时看”要拆成用户实时旁观和模型实际接收视频两层**，普通 CLI 做关键帧，不伪造实时能力；第三，**桌面输入必须是独立且可收口的事务**，动作可能已经造成外部副作用，不能盲重试，也不能用 CLI 状态替代操作系统停止确认。

UFO 提供 Windows 的混合目标和同意门控参考；OSWorld 提供实际驱动、错误处理和独立验收参考；Anthropic Demo 直接证明本地预览与模型回合可解耦。三者不建议整仓嵌入 HarnessMate；取设计思路，以插件原有宿主、各 CLI 支持的正式扩展协议和本地最小权限驱动实现。若以后直接复用任何源码，应保留相应许可证和归属说明。三套项目的测试仅静态阅读，没有编译、运行或进行模型/OS 实机验证；全面兼容性、性能和安全需后续 HM 原生测试。

## 7. 专职模型微型 Harness vs 各 CLI 直接 MCP：源码支持的选型

用户新增需求是确定谁真正作出桌面操作决策。问题其实有三个相互独立层次：设备驱动的归属、模型行动循环的归属、视觉 grounding 的归属。先把设计区别讲清楚。

| 路线 | 模型 loop | 视觉 | 调用者和结果 |
| --- | --- | --- | --- |
| A. 直接 MCP | 当前正在工作的 CLI 模型规划、观察、点击、检查 | 有图像内容通道的原生模型可看关键帧；不能看图只在语义夹具支持的范围执行 | 同一会话直接收到观察与动作回执 |
| B. 专职 CU worker（推荐的第二入口） | 由现有 HM 编排器启动/持续管理一个用户选定原生 CLI+模型会话；专职模型完成整个 GUI 子任务 | 该 worker 的实际图片消费/grounding 能力必须验收，调用方不必看图 | 其他 CLI 通过任务入口派活、查询、取消、接收机器确认过的结果 |
| C. 独立 API micro-harness（后续可插拔） | 插件自行管理 model client、action/tool loop、历史/缓存、取消、预算、用量和服务商路由 | 可挑选低延迟专用视觉模型；未来公开支持视频流的接口才接收直播帧 | 同 B 的任务入口；设备权限同一 service，不额外授予命令执行 |

核心建议：**统一设备后端、先通 A、再让 B 做可选的专职执行入口；C 不作为 V1 必选。** 这种选择并非回避专模优势。B 已实现用户所说“其他 CLI 模型发布任务，另一个模型操作”，只是复用了 HM 本来就在做的多 CLI 编排功能及官方 CLI 模型路由、认证和权限，而不是再造一套小型 CLI。等 A/B 测出主要瓶颈在工具/模型回合协议且专用 API 路线可明显缩短时间，再加入 C。对于用户直接使用的 Skydive 风格桌面协作，B 有机会成为默认（尤其长任务、多视觉步骤），但必须在真机证明后配置。用户/调用者应明确知道当前执行者，不默认向另一个模型或收费方式发送截图。

### 7.1 为什么不是只做其中一路

- UFO 证明了可以把 Windows UI 动作、截图、UIA 检测做成多个 MCP 工具，并由独立 AppAgent 管理整个循环；它的 HostAgent→AppAgent 职责分离启发专职执行。与此同时，设备端 FastMCP 提供的数据/动作函数并不要求只能服务 UFO 自己的模型。组织结构可以复用，模型身份无需写死。
- OSWorld 用同一个 desktop_env 载入不同 mm_agents，甚至让同一基准模型使用图像、语义树、混合观察的不同形式。说明模型、传输和桌面执行可以独立替换。专职模型不一定比当前 CLI 强，需测实际模型视觉定位、工具表达、动作恢复和完成率。
- Anthropic Demo 的 sampling_loop 通过 provider 选择 API client、管理工具组版本、prompt cache、图片历史、工具结果、错误和中断消息。它说明只靠 MCP 工具并不等于一个独立 harness：C 必须自己承担适配、用量、工具循环和状态修复。HM 已有原生 CLI 层和编排器时没必要为了专职 worker 复制这一大块代码。
- 独立视觉 grounding 服务也不等于专职行动者：UFO 的 OmniParser 仅检测目标，AppAgent LLM 继续负责规划。HM 若将来引入小模型做局部定位/OCR/目标检测，应作为可选感知组件，主模型仍有明确行动决策权，不能由检测结果绕过授权。
- B/C 的任务起点有额外派发/启动/会话协调开销，也有父任务和 worker 分歧、跨会话队列/结果丢失、权限继承错误等风险；但长 GUI 任务可避免高成本主模型每次重新看图。短 GUI 动作与代码开发紧耦合（改代码→观察窗口→立即修代码）倾向 A，因为项目上下文就在当前会话。

### 7.2 真模型/真引擎选型测试（不以模型规格表代替）

先验证**图像确实进入了模型**：在专用夹具窗口中随机放置仅像素可见的中文或图形目标，不暴露 OCR/UIA/文件路径，返回 MCP 标准 image content。要求模型选中正确目标并提供该帧对象，不允许通过读取本地路径/程序直接取夹具答案；随后变换目标位置、颜色和布局，证明模型消费新帧。仅工具调用日志证明 image bytes 已发送，不证明模型收到视觉内容。若失败，要区分 CLI/MCP 丢图、模型无法定位、缩放边界映射错误，而非简单归为识图差。纯文本另测有真实 UIA 控件、无像素依赖目标；不能把它的成功计作 visual 支持。

固定任务集建议：
- 图像 grounding：无 UIA 的自绘控件、很接近的图标、低对比度小按钮；随机布局和 ROI，经模拟 DPI/真机 DPI 测 hit 判断、误触率、局部重新观察。
- 语义 grounding：真实 UIA 按钮/编辑框、重复名称的两个元素、中文/英文输入，上下文修改后 ID 重新生成。检查是否优先使用可靠语义、是否拒绝过期 ID。
- GUI 序列：1 步点击；6–10 步表单/文件操作；20+ 步跨窗口长任务、慢加载、对话框变化；在途中插入人工纠正、焦点丢失和预设风险确认。
- 任务成果：独立检查指定文件字节/单元格/测试 Web 页面状态，不用模型的文字或截图单独判成功。把环境故障、主动拒绝、预算耗尽、模型失败、未授权拒绝分开统计。
- 专职任务回传：不同父 CLI 派给同一 worker；不具备图像路径的父端能收到结构化事实结果；等待期间父模型不必每步轮询；相同 requestId 只启动一次；不同目标冲突排队；用户 Stop 后父/worker 状态更新，不会自动恢复旧指令。

以 A 和 B 分两组实验：
1. A/B 使用**同一实际模型、思考档位、官方 CLI、同样视觉输入/分辨率、共享驱动、安全设置和初始桌面**，测路由和任务交接的纯增量。
2. 保持其他条件不变，B 换为候选快视觉模型。不同模型要记录真实引擎、版本、模型可验证标识和档位；至少重复若干次同任务随机布局，再报告成功率、成功耗时中位/P95（样本量不足则只报单次/中位及范围），不可宣布单个成功 demo 是模型强度证明。
3. 记录 dispatch→首观察、捕获/编码、adapter 送达、模型实际可解析决策、准入检查、OS 输入、应用结算、后置观测、父任务收到结果；统计观察陈旧度、错误动作率、重新定位/重试次数、用户干预、失败恢复和真实模型用量/费用。图像 token 无供应商真实统计就标未知，不将 SDK base64 大小直接折算成 token；不把等待用户批准时间当模型速度。
4. 费用/延迟仅在相同成功与风险水平比较。B 的额外派发归并代价 H，真实每次需要决策的时间 A 与 B，专职模型只有在 N·(A−B)>H 才可能就耗时划算；N 是实际重新观察/决策回合，不是鼠标操作数。此公式为控制实验设计，不是性能实测。

### 7.3 权限、任务交接和结果回传

任务请求必需：调用者 identity、parent session/turn、requestId、用户授权范围引用（不是调用者自填的 allowlist）、明确目标、完成判据、最大用时/动作预算、必要产物目标位置；可选上下文须明确数据来源。服务分配 executionId/actor，先发 acknowledged 状态，等待用户选择目标及授权 worker。只分享完成该任务所需的选定上下文；不主动发整个父对话、截图、项目或凭据给另一模型。独立 API 更不允许复用非官方 SDK 凭据或假装用户交互。

所有路径的物理设备输入权限仍属于 host 层。同设备 lease owner 可以是父会话或专职 worker，**不得二者同时拥有**；必须经用户授权和设备 broker 切换，原 lease/排队动作立即失效。worker 拿到的权限不超过用户批准的目标和动作范围；父模型的自动执行权限不能替代桌面和敏感动作审批。高危操作由用户确认并绑定动作和实际窗口/对象，通过后若工况变了重新观察；不是由父模型检查一句“可以”放行。

结果通过 durable execution/event 关联 parent→worker，并与具体 action receipts 及验证结果绑定；状态至少区分 queued/running/awaiting_user/paused/completed_verified/completed_unverified/failed/stopped/unknown。只有有真实验证判据才叫 verified。成功结果给事实摘要、已产出的授权文件或结果引用、独立验证证据；即使父端只支持文字也能使用。不能默认回传每帧或全屏录像；若父端请求截图须单独符合当时的授权范围、当前模型/供应商以及数据保留策略。取消立即在设备层 fail closed，然后中断 CLI；若 worker 没响应仍不得注入新动作，已发生的动作不可承诺回滚。任务未知/结果未确认状态不得作为上游继续写入或重复派发成功的依据。

最终选型不依赖某个 CLI 名称或能力宣传，而取决于当前实际模型观察、决策、动作安全和回传能否连通。V1 需先把共享设备后端、权限/Stop 和真实 MCP 关键帧回合做实；专职角色复用现有编排器。若某类无原生 MCP 的 CLI 连父端任务通道都不具备，就不能宣称自动派活可用，后续再按正式接口补适配。
