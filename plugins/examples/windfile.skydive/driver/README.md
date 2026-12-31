# Skydive 窗口级本机驱动（独立插件）

与 HarnessMate 原来的 hm.plugin.computer-use 相互独立，不覆盖旧插件；这里只提供窗口设备 API，用户授权、CLI session、模型帧代次、动作去重及 worker 编排由上层 broker 负责。

## 平台与依赖

- Windows 10/11：Windows PowerShell 5.1、.NET Framework 4.8（系统组件）；无需安装驱动、管理员权限或 Python。插件携带 `SkydiveWindowDriver.dll`（AnyCPU managed DLL），`RunWindowDriver.ps1` 校验该固定文件的 SHA-256 后在受管 PowerShell 进程加载。仅在源码开发版缺失 DLL 时从固定 C# 文件 Add-Type 编译。运行需要系统允许执行本地脚本；若系统执行策略拒绝，明确不可用，不用 Bypass 或修改执行策略。预览和输入只针对用户选择的可见、前台、完整落在一个显示器的普通窗口；跨屏/最小化/遮挡/高权限失败/安全桌面不自动降级为整屏操作。
- Linux：用于 X11/隔离 Xvfb 开发和实测。Python 3、系统 libX11/libXtst，标准库 ctypes 与 PNG 编码；无第三方 Python 包。配置 `linuxDisplay` 和 `linuxXauthority` 的本地显示/认证文件路径（`:N` 或 `127.0.0.1:N`，由用户在面板设置，而非由模型指定）。无 X11 显示时明确不可用；非原生 Wayland、不等于所有 Linux 应用均支持。Linux 文字输入当前只支持可映射到键盘布局的 ASCII 与基本换行/Tab；Windows 使用 Unicode SendInput。
- Windows 命令仅为 `powershell.exe -NoLogo -NoProfile -Mta -NonInteractive -File <固定 RunWindowDriver.ps1>`，Linux 仅为 `python3 -u <固定 x11_driver.py>`；由 HM `ctx.runtime.spawnCli` 管理。没有任意 shell、脚本执行入口、远程监听、剪贴板能力或隐式权限提升。用户仍需知道所选应用本身可以产生网络/文件等副作用，不对应用语义作万能限制。

## 行为与安全边界

- 窗口 ID 绑定 HWND/XID 与可读进程身份。Windows 使用 PID、进程起始时间和窗口类/线程摘要；Linux 某些夹具没有 _NET_WM_PID，则记录 PID=0 并使用 XID/标题/类/显示器指纹，不能当作强进程隔离。
- `listWindows` 仅枚举窗口元数据，不能从列表取得截图或输入权；broker 必须先经授权创建设备实例。实例首次捕获锁定该目标，另一个目标即使同一会话也拒绝。
- `capture(...,{markModel:true})` 记录模型真实观察的指针位置；普通 UI 预览不替换该模型基线，`verifyPreviousPointer:true` 派发前由原生 helper 拒绝真人移动或仍按下的键。窗口任意内容/几何变化、陈旧帧由上层 digest、bounds 校验处理，helper 再检查前台、点击命中和真实坐标。无钩子、无全局键盘记录；无法发现移走后恰好移回同一位置的所有真人输入，前台/光标检查与 OS 输入调用之间仍有竞争窗口。
- Windows 单次旧式观察先使用整窗 PrintWindow；分层窗口或失败/采样全黑时，只在确认完整前台无交叠的条件下抓该窗口区域（不是整桌面）。连续采样和其新鲜预检都使用同一可见目标区域快速抓取路径，校验物理坐标/尺寸、捕获前后身份与焦点。没有 Windows WGC/D3D 捕获、后台被遮挡捕获或跨窗口弹框控制承诺。受 UIA 支持的密码控件、密码焦点和受保护/系统管理窗口予以拒绝；自绘敏感数据无法可靠检测，用户不要授权含秘密的窗口。在竞争条件下不能把只读区域截图等同于绝对无私密像素泄漏。
- Windows 新鲜模型观察的 UIA 提供有界控件角色、标签与坐标，连续帧不重复完整 UIA 树（每次原生获取仍查可见 password 和密码焦点），当前没有 UIA Invoke/SetValue 后台执行；键盘动作需要能确认焦点控件属于该窗口。Linux 只用真实窗口像素，无无障碍语义树。
- 图像保持实际物理尺寸，最多 2 MiB。Windows 单次观察必要时 PNG 转 JPEG 降质量，连续帧优先 JPEG（88/72/52/40 品质回退），不改尺寸；Linux 过大拒绝，避免未经校验缩放。
- 每个键鼠原语都检查边界、目标、前台、授权帧；无自动夺焦。滚动/点击/双击/拖动/文字/有限按键返回「输入已递交，实际业务效果未验证」。不重放不确定的输入。
- 停止立刻封闭请求，先关闭 stdin（至多 350ms 给当前有限原语释放自身配对事件），再由 HM 终止受管进程并等待确认退出；未确认返回 `ok:false`。Windows 配对 down/up 一批 SendInput，部分插入时尽力释放本进程已知的 down；Linux 错误/SIGTERM 尽力释放自己尚未 up 的键和按钮。SIM/OS 已递交的动作或已结束进程不能回滚；绝对强杀可能中断释放，人工仍需核查，禁止自动重播。

## 持续桌面视觉流与真实原生指引层（优化基线）

这是持续采样而非由每次模型请求临时截图：`startStream(target,{fps:8})` 启动 native 定频采样，窗口保持授权、可见前台时独立获取实际像素，只留最新原始帧/哈希/编码缓存。支持 1–12fps 目标；频率由机器与窗口实际性能决定，不模拟补帧或追赶队列。丢弃被更新的未拉取帧，计数不代表没有通过其他入口推送。最新帧过旧（native读取及宿主实际收到时均检查 >500ms）、失焦、遮挡、目标消失/几何变化或原生捕获失败，明确停止或拒绝，不悄悄扩大到整桌面。真实原生停流故障同步通知 broker；原生和 JS 双重保留错误并禁止新 capture/guide/execute，窗口重新切回也不能自行恢复，直到明确新 streamStart 成功。正常停止使旧执行观察失效。

- `capture({preferStream:true,markModel:true,verifyPreviousPointer:true})` 在当下复核目标、几何、前台、真人指针、held keys 后，只取真实最近帧；缓存帧中的指针也必须与先前 model pointer 一致。UI 预览不得替换模型指针。动作前 `preferStream:false,verifyPreviousPointer:true` 强制实时捕获，再由原生 helper 输入前复核。预检后的150ms仅是给即将到达的动作优先机会、暂缓后台采样，不是放宽帧时效或新增授权。
- 每帧携带实际时间戳、序号、原生 captureMs/encodeMs、是否复用编码及 delivery(fresh/cached/push)、真实帧龄、目标fps与采集/丢弃/变化计数。模型/预检按需请求32×32 raw RGB 块 SHA-256（边缘块实际尺寸，行优先）；完整帧 SHA-256 对原始 RGB，不受 PNG/JPEG 压缩变化影响。只缓存最新原始帧，重复像素复用编码，块哈希惰性计算。
- 原生助手每秒最多推送一次最新视觉帧给 JS 单槽缓存。 `latestStreamFrame(target)` 返回真实带时间戳的 **contextOnly** 帧，不占用待完成 RPC，不可拿来授权点击；超过1500ms或停流/失焦/撤权即失效。普通 CLI 可用最新图片/无损 UIA 新鲜观察，不要求视频分析能力。可视频/流式模型只是上层可选能力，不宣称普通 CLI 模型一直消费视频帧。
- 原生命令和采集共用串行设备 dispatcher，模型推理期间真实持续采样，短原子动作之间继续采样；一个长阻塞 Windows API/输入调用期间不保证新帧进来，只能读明确采集时刻的最近上下文帧。独立采集线程/WGC需 Windows 实际环境另测。原生 stream 不是 H.264/WebRTC 媒体链路，当前就是有时间戳的最新帧序列。
- `guide(target,annotation)` 实际绘图到选定窗口上方：Windows 独立 WinForms UI 线程 layered/click-through/no-activate，显示 AI GUIDE；X11 使用 override-redirect、形状边界限制和空输入形状（无全局鼠标钩子）。仅在目标窗口内，指引 TTL≤15s、目标/焦点/几何漂移或停机即清除；捕获前隐藏（Windows DWM flush 后再验证）以免污染原图，完成后复核再恢复，派发真实操作前清除。覆盖层失败反馈不可用，不把侧栏上的点伪称为桌面覆盖。Linux X11 核心字体对非 ASCII 标注降级为问号，Windows 取决于系统字体。

## 条件帧 / 单次原生预检派发（新优化）

普通截图调用不变。支持精确原始 RGB SHA-256 的上层，可以在已真实接收同一目标图像后，把其 hash 作为 `capture(target,{knownFrameHash, ...原参数})` 的可选条件。原生先验证当前窗口、实际几何、前台、指针/按键（请求复核上一模型指针时）、采样实际时间；比较最新真实光栅的完整 hash。如果完全相同，只返回 `unchanged:true`、targetId、bounds、width/height、pointer（JS 内部用于守卫）、tiles 的完整 hash/布局、真实 capturedAt/sequence/age 和 `encodingSkipped:true,encodeMs:0`，不编码、不复制 base64、不重复逐块 hash。否则照常返回完整真实图片和按需块哈希。上层只有确认自己拥有该目标及相同几何/hash 的旧图后才能复用旧图；不是假造新图或把旧图当新采样。旧调用没有条件时始终完整返回。cached 条件帧不授予旧式分离 `execute` 的可执行观察；原生新鲜预检仍可用条件元数据核验，不把重复缓存当稳定的新画面。

`conditionalExecute(target,{expectedFrameHash,expectedBounds,action})` 必须来自已经真实 markModel 的图像锚点，由上层 broker 持有模型所见 hash/边界和仍有效授权；JS 和原生各自锁住该目标的模型指针/边界，普通预览不能刷新该锚点，正常停流/重新启动、故障、执行或失败后旧锚点失效。在同一个原生 dispatcher 请求内清除指引层、验证目标和当前真实前台/边界/真人输入、强制重新采集并计算 RGB hash。相同则不再生成预检图片，直接走原有键鼠方法的再次焦点、指针、边界、点击命中及 held-key 检查。不同则明确从未派发输入，返回 `{ok:false,notStarted:true,stale:true,frame,preflightMs}`（这一次真实采样的新图及完整 tile hashes，供明确重规划；不是自动重试）；其它可确认发输入前拒绝返回 `{ok:false,notStarted:true,error,preflightMs}`。成功返回原输入回执加 `verifiedAt,preflightMs,actionMs`。进入输入原语后的异常、连接中断和超时仍为未知结果处理，不自动重试。单个原生命令减少编码、序列化和两次 RPC 之间的竞态，不表示 Windows/X11 应用像素与 OS SendInput/XTest 在硬件上是一个不可分割的原子事务。

`startStream(target,{fps:8,pushContextFrames:false})` 启用普通 CLI/worker 的原始最新帧采集模式（默认 true 保留旧接口与 Live 上下文图）。即使没有任何 pull 请求仍持续抓取并计算真实 RGB hash；不主动编码/发送每秒的图片，仍立即发送真实故障事件、锁存并撤权。模型从真实 guard 后 latest/fresh 或条件帧消费，不强迫它具备视频分析能力。模式明示为 `stream.pushContextFrames`；Live=true 时仍保持每秒最多一张 contextOnly 图片与安全守卫。

### 新优化的真实高复杂度静止窗口 A/B

选定隔离 Xvfb 的 1280×720 自建窗口，放置 700×640 固定种子高熵 RGB 纹理；普通 CLI 不推图模式，两组具有相同真实前台/指针复核及窗口像素，ABBA顺序，直接统计原生 stdout JSON+base64 的实际响应字节（不含独立视频推帧），同样等待间隔：

| 原生数据路径 | 旧全图 | 条件元数据/单次原生执行 |
|---|---:|---:|
| latest 读取 p50 / p95 (ms)，各20次 | 207.22 / 442.11 | 45.34 / 164.63 |
| latest 读取中位响应字节 | 1,887,391 | 763 |
| fresh 读取 p50 / p95 (ms)，各12次 | 293.01 / 743.15 | 56.83 / 182.41 |
| fresh 读取中位响应字节 | 1,887,390 | 762 |
| fresh预检及真正输入 p50 / p95 (ms)，各12次 | 186.38 / 556.46 | 50.17 / 134.39 |
| fresh预检及真正输入中位响应字节 | 1,887,676 | 254 |

并行工作高负载导致一次完整缓存图收到时已陈旧（860.42ms 调用耗时）：严格拒绝、记录，试验另取符合守卫的新样本；没有放宽 500ms 帧龄。条件元数据大幅降低数据传输/解析，且不做重复 PNG/JPEG 编码；对持续变化的画面仍必须完整传图。上述只测原生驱动/真实输入前置耗时，不是模型推理或全部业务耗时。全部 24 次逐动作 A/B 真实按钮输入，每次核对独立 GUI 实际事件；另一动态 hash 变化用例零输入、返回新图片，明确重规划才有一次点击。累计25次真实点击、旁窗0。no-push 模式约1.6s无截图请求仍实际采到13帧，真实失焦后恢复也不自愈；实际指针移动拒绝；正常停流使旧 atomic 锚点失效。原始含每个样本的时间、真实响应字节及拒绝计数见 `tests/conditional-native-benchmark.log`。较轻负载首轮（旧 push=true 比较）得到 latest p50 93.48→3.90ms，fresh 102.30→21.71ms，预检及输入 142.55→47.42ms；首轮安全测试已遇到真正 stream 提前锁存 TAKEOVER_INPUT，因此当时测试脚本在该断言退出，修改断言后完整校验均通过，保留该日志说明而不冒称每轮脚本全绿。

固定包装器之后复跑完全退出0的样本（同样的高复杂度静止目标和 no-push 采集，未出现过期样本）：

| 原生数据路径 | 全图/两次 RPC p50 / p95 (ms) | 条件/一次 RPC p50 / p95 (ms) |
|---|---:|---:|
| latest（20+20） | 142.01 / 340.73 | 31.31 / 97.84 |
| fresh（12+12） | 283.90 / 743.09 | 93.16 / 183.39 |
| fresh 预检及实际输入（12+12） | 174.18 / 292.38 | 49.97 / 333.65 |

这次实际响应中位字节仍为 1,887,391→763（latest）及 1,887,676→254（输入），但单次派发 p95 受云端调度影响并未比全图更快；不得宣称所有动作尾延时均改善。25次真实按钮点击、旁窗输入0；不推图模式约1.6s无 pull 实际采到12帧。全部断言及脚本退出0；日志 `tests/conditional-native-confirmed.log`。旧键鼠、原生协议、新旧连续采集/覆盖层套件均复跑退出0，见 `conditional-regression-legacy.log`、`conditional-regression-raw.log`、`conditional-regression-stream.log`。覆盖层活动时每次真实抓图会短暂隐藏其标记，非永久不闪烁覆盖层；一次早期完整图 hash 未匹配（未定位应用暴露事件/重绘差异），后两次真实 hash 均通过；一次最后阶段根屏探针恰好在 stream 隐藏区间读到普通像素，修正测试为在有界时间内实际观测到标记，再 stop 核对清除。失败记录依然保留，不声称所有运行均一次全绿。

## 验收与可复现构建

### 本次云端验证

- Windows 原生 C# 用微软官方 Roslyn 4.11.0 / C# 5 / Microsoft .NET Framework 4.8 参考程序集真实交叉编译成功，`/target:library /nostdlib+ /deterministic+ /optimize+ /debug-`。使用微软官方 .NET Runtime 8.0.34 Linux x64（下载包校验官方 SHA512），未在 Linux 运行 Windows 程序。
- 当前条件帧／原生单次派发版本编译产物 SHA-256：`70ea394219ab576c527bb70eaf887dbe17cb742c2f79e7c7aa6f81f8e7a1703e`；源文件 SHA-256：`2b1f920b824d8220e7d1ebbd88730fcdeffc67b65ffb6c9ed4c34f6a5866b834`（旧 1.1 交叉编译产物及已交付基线仍保留独立包）。交付物为 PE32 managed DLL（AnyCPU，不是必须 32 位）。另编译独立 WinForms 测试夹具的 WinExe 成功。尚未实测 Windows PowerShell 装载、交互登录/系统 DPI、UIA 或实际 Win32 SendInput；不得称为 Windows 真机已通过。
- 三轮隔离 Xvfb 真 GUI 测试通过：选窗、500×320 原始 PNG、真实按钮点击 1 次、输入并退格后实际 TextBox 值 `Skydive 246`、真实滚动 2 次、拖动事件、旁窗输入计数为 0；拒绝换授权目标、越界、resize 后旧观察、失焦、模型快照后真人移动（即使穿插 UI 预览）；动作进行中 stop 确认 helper 退出、文本稳定、无继续捕获。原始日志：`tests/x11-acceptance.log`。使用受管接口形状的 test adapter 启动真实原生 Python 进程；它不是替代整个 HM 安装 / MCP 模型链路验收，后者单独验证。

### 本轮连续视觉真实测速

使用 1600×900 隔离 Xvfb，选定自建 1280×720 应用动画窗口，未依赖任何真实账号。native 不接模型或 UI 捕获请求约2.4–2.51s仍实际采到17–19帧，多轮6.2–7.9 fps/目标8（最终故障守卫回归7.86 fps），最新异步帧携实际序号与龄期；真实根屏像素检查确认青色 AI overlay、空 input shape 的点按真实穿过到按钮（点击计数1）、隐藏捕获 raw hash一致、TTL/焦点漂移/停止清除；缓存模型观测前真人移动仍拒绝，窗口 resize 源端停止采样并清除缓存，遮挡/失焦也停流并清除；即使焦点恢复，真实故障仍锁定直到显式成功重启。另有 raw native stdio 测试完全不使用 JS 监听器：故障后 fresh capture/execute 全拒，normal stop 不清故障、显式 restart 后恢复，但正常停流使旧可执行观察失效，夹具点击仍0。单个小色块变化为9/920 tiles。

在同一窗口、同样动画、80ms调用间隔、ABBA顺序各20次（**两路都实时复核上一模型指针与焦点**）：

| 实际测量（ms） | 新鲜截图 | 原生最新缓存 |
|---|---:|---:|
| 拉取耗时 p50 / p95 | 37.12 / 54.08 | 11.65 / 25.84 |
| 实际帧龄 p50 / p95 | 7 / 13 | 38 / 106 |
| native 采集 p50 | 26.14 | 23.56 |
| 底层上次编码 p50 | 6.74 | 6.38 |

native latest 20次确实取到15个不同序号/像素哈希，PNG编码均约16.7KB。这是约3.19倍 p50 / 2.09倍 p95 的本地取帧请求速度提升，不是声称模型推理/端到端任务完成时间等比例降低。未经指针复核的第一轮另测 fresh 39.96/77.59 vs cached 8.63/19.57ms；优先采用有守卫的对照。实际编码时长表示底层最近一次编码，不是每次拉取都会花这段时间。云端 CPU、压缩内容与 TCP/X11 fixture 会影响具体帧速；Windows尚无真机吞吐数据。

并行构建造成的高负载复测（同样有真人守卫）中 fresh p50/p95 76.34/462.61ms、cached 11.28/47.45ms，但单次 cached RPC 最高500.79ms；native测得最大帧龄387ms、5次明确复用编码、17个不同采集帧。宿主接收时再检查真实帧龄，超过500ms拒绝，不把过期画面当实时。完整原始样本和回归日志见 `tests/stream-guarded-benchmark.log`、`tests/stream-guarded-benchmark-final.log`、`tests/stream-guarded-final.log` 和 `tests/legacy-final.log`，Windows现场脚本所测原生覆盖/stream/真实键入为待实机检查。

### Linux 重跑

在独立本地测试环境安装/准备 Xvfb、xauth、Tk（系统 Python 有 Tk）、Node.js 后运行：

```sh
HM_XVFB_DISPLAY=:247 sh driver/tests/run-x11.sh
# Continuous stream, independent overlay and gesture fixture:
HM_XVFB_DISPLAY=:248 HM_XVFB_SCREEN=1600x900x24 HM_XVFB_TEST=x11-stream.test.mjs sh driver/tests/run-x11.sh
# Guarded equal-scene A/B benchmark:
HM_XVFB_DISPLAY=:249 HM_XVFB_SCREEN=1600x900x24 HM_XVFB_TEST=x11-benchmark.test.mjs sh driver/tests/run-x11.sh
# High-entropy exact same-pixel conditional IPC / one-command input A/B:
HM_XVFB_DISPLAY=:250 HM_XVFB_SCREEN=1600x900x24 HM_XVFB_TEST=x11-conditional.test.mjs sh driver/tests/run-x11.sh
# Raw native wire validation, without any JS fault listener:
HM_XVFB_DISPLAY=:251 HM_XVFB_NATIVE_TEST=1 sh driver/tests/run-x11.sh
```

脚本创建新的虚拟屏幕、随机 cookie、两份自建 GUI 窗口并在退出时关闭，绝不使用现有 DISPLAY。仅在云端 AF_UNIX 受限且网络环境隔离时，测试可指定 `HM_XVFB_TCP=1 XVFB_BIN=/path/to/Xvfb`（本次 SSD 独立下载 Debian 包后解压使用，未全局安装）。测试完保留最小状态日志，删除临时 cookie。

### Windows 实机验收（由操作者在专用测试桌面运行）

请勿在日常工作桌面运行测试。测试会移动鼠标、输入键盘到自建窗口，要求有明确操作授权，并在测试期间勿操作其它窗口。确保 Windows PowerShell、.NET 4.8、Node.js 可用，进入新插件根目录：

```powershell
$env:HM_SKYDIVE_WINDOWS_TEST='1'
node .\driver\tests\windows-native.test.mjs
Remove-Item Env:HM_SKYDIVE_WINDOWS_TEST
```

测试自己编译并启动 WinForms 夹具（不借真实应用）；必要时按测试输出将 “Skydive Safe Fixture” 切到前台。以实际 fixture JSON 中的点击/Unicode 输入/退格/失焦/resize/人工移动和真实进程退出作为结果。另需人工在专用虚拟机测试：125%/150% DPI、屏幕左/上方负坐标、遮挡窗口、保护/锁屏（只验证拒绝）、图片上限、双击/滚动/拖拽的实际业务效果；模型/工具链路由 HarnessMate 主测试负责。

### Windows 本地源码重建

使用系统 .NET Framework C# compiler 对固定源文件编译。正常交付不需要执行下列步骤。开发者修改 C# 后需重新审核与更新 launcher 中的 SHA-256。

```powershell
$fw=Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319'
$wpf=Join-Path $fw 'WPF'
& (Join-Path $fw 'csc.exe') /nologo /target:library /codepage:65001 /optimize+ /out:SkydiveWindowDriver.dll /r:System.Drawing.dll /r:System.Windows.Forms.dll /r:System.Web.Extensions.dll "/r:$wpf\UIAutomationClient.dll" "/r:$wpf\UIAutomationTypes.dll" "/r:$wpf\WindowsBase.dll" WindowDriver.cs
if ($LASTEXITCODE -ne 0) { throw 'Build failed' }
Get-FileHash SkydiveWindowDriver.dll -Algorithm SHA256
```

从 driver 目录执行；交叉编译与系统旧 csc 的二进制不保证相同，均需验证引用集和所生成的文件哈希。不直接拷贝临时 Windows 运行时或私有路径到用户机器。
