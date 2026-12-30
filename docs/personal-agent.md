# Mate 个人 Agent 1.0.0

适用于包含插件收件箱和本机信任机制的 HarnessMate Desktop。开发基线为公开仓库 main 的 ee5a014d71d8ebf7861cd026c915ff5ea6d2d47c。保持桌面内核、原有电脑操作、浏览器和远程插件不变。

## 安装与第一次对话

1. 使用可信来源的 hm.plugin.personal-agent-1.0.0.zip，核对 SHA-256。将它单独放入桌面插件收件箱，默认在 ~/.harnessmate-desktop/plugin-inbox/，自定义路径以桌面显示为准。也可直接解压到新目录，在插件管理中点「从目录安装」，选择含 harnessmate-plugin.json 的目录。
2. 在桌面检查版本 1.0.0、插件 ID hm.plugin.personal-agent，选择「信任并接入」。此插件在宿主进程执行，能使用本机和跨工作区权限。请勿对来源不明的包授权。「普通权限」无法提供所需服务。确认在非恢复模式下启用插件。
3. 在受信任工作区创建一个可正常对话、手动审批的普通会话作为模板。不支持 AGY、只读镜像或归档会话。左侧「个人 Agent」或「插件工作页 → 个人 Agent」选择模板，点击「创建个人会话」。插件会按模板工作区根目录、引擎、模型和推理档创建独立会话。不会复制模板的历史或复用其原生线程。
4. 试发「请记住测试代号青松，回答收到」，再从手机问「测试代号是什么」。可在「管理」填写长期偏好后点底部「保存设置」。聊天页可搜索历史，任务页可取消、看结果、复制到草稿。「原会话」用于查看引擎原始输入、工具详情和处理审批，里面包含插件的上下文和工具指令。请保留该会话，避免归档、删除或修改其引擎与权限。
5. 任务使用所选 CLI 的真实账号与权限，可能产生费用。禁用新任务请点「暂停」。已启动的任务需在任务页另行停止，已发生的外部操作不会回滚。卸载之前先停止任务、撤销手机连接和窗口授权，然后在插件管理停用插件。停用保留历史和配置，再启用会处理未取消且到期的工作。

## 执行、定时和管理

- 首页发送给 Mate 或下拉选择已授权会话直接派发。「管理」可新建工作会话、勾选委派范围、检查状态和停止当前轮次。只有本机可扩展委派范围，保存后 Mate 和已连接设备都能向这些会话派发新任务。派发的正文与结果会进入共享记录，请勿勾选不应共享的工作区。
- 可试「把检查 README 的任务交给工作会话，等它完成后向我汇报」。Mate 通过带本轮随机标记的结构化回复请求委派、查询、读历史、浏览器操作或唤醒。按轮验证并串行调用，最多 12 次工具反馈。单次派发返回任务 ID 仅表示已入队，最终状态依据运行时回执。执行结果不确定时会标记「需核对」，不自动重发。模型是否遵循工具指令依赖具体引擎。终端权限和执行审批仍由宿主处理。
- 「定时」可设置一次、每小时、每 24 小时、每 7 天。API 最短重复间隔 5 分钟。定时执行依赖桌面守护进程运行，不会唤醒关机或睡眠中的电脑。下次启动会补跑一次过期任务，重复任务成功后按原周期计算下一次，跳过错过的周期。固定间隔不随夏令时调整。任务可在手机或桌面取消。
- 勾选「允许 Mate 主动安排后续检查」并保存后，可试「先整理状态，10 分钟后再主动检查一次」。每个任务可安排一次自动回访，每条链最多连续三次，每次间隔 1 分钟至 30 天。关闭开关会取消排队的自动回访。手动定时不受开关影响。最多保留 128 个未结束任务。
- 电脑操作需 Windows 版原有 hm.plugin.computer-use、会话模型工具和支持工具的引擎。在管理页选择窗口，完成宿主授权，要求 Mate 使用 hm_computer_use 操作该窗口。可在原生浮层或管理页停止。不会向手机暴露窗口输入、截图或任意命令接口。
- 专属浏览器使用本机 Chrome、Edge 或 Chromium。必要时启动桌面前设置 HM_AGENT_BROWSER 为浏览器绝对路径。在「管理」逐行填写允许的 HTTPS 来源，保存后可「打开网页」，或让 Mate 读取页面、按编号点击、输入、按回车、滚动和后退。每次使用独立临时目录，通过进程管道控制，关闭或闲置 15 分钟后清理。登录状态不会复用普通浏览器。第三方资源也可能被阻止，复杂页面、跨域框架和新窗口可能不可用。来源限制适用于插件自动操作的标签页，不构成网络沙箱。仅授权可信站点，不要输入机密或授予高风险站点访问权。本地 HTTP 测试仅支持显式授权的回环来源，勿授权桌面管理端口。

## 手机接入

桌面为唯一执行端和记录源。在桌面「移动配对」启用 HTTPS，通过可信局域网或 VPN 互通。不要把控制端口映射到公网。详情见 [远程 HTTPS](remote-https.md)。首次配对前核对地址和证书。每台新设备单独生成链接。

- 网页端使用系统已信任的证书。在「个人 Agent → 管理 → 手机同步」点「生成手机二维码」，用系统浏览器扫码。可保留去掉 # 及其后内容的页面地址。网页只使用限本插件的安全 Cookie，凭据有效 30 天。页面关闭后仍可在电脑运行任务，网页重新打开后同步。不要跳过浏览器的证书警告。
- Android 6.0 及以上可安装 Mate-Companion-1.0.0-local.apk。独立测试签名包 dev.wind.mate.companion 仅声明网络权限，和原 App dev.wind.agent 可并存。将完整一次性链接私下复制到伴侣输入框，核对电脑显示的 HTTPS 地址和完整 SHA-256 指纹再连接。伴侣按桌面叶证书指纹、有效期和主机名校验 HTTPS，支持匹配的自签证书。证书变化需重新配对。
- 每个邀请两分钟内仅可使用一次，重新生成会使前一个未使用邀请失效。连接即允许查看共享历史、派发、定时和停止个人 Agent 任务。网页和伴侣的授权记录可在桌面「管理」重新加载后逐条撤销。原生配对设备需要另行勾选授权，宿主撤销仍有效。
- 手机在前台增量同步。断网期间网页仅暂存待发命令，伴侣还缓存已同步的消息和任务。恢复网络后按请求 ID 补发。离线时停止不会立即生效。伴侣将连接密钥用 Android Keystore 加密，缓存和队列保存在应用私有目录，未对聊天内容额外加密。断开或连接失效后清除伴侣缓存。桌面仅存手机专用令牌的摘要。桌面数据位于既有数据目录下独立的 pa_ 表和专属会话中。
- 原版 Android Mate 私有工程未取得，未改动其源代码、数据库或签名。此版交付独立伴侣、手机网页和可嵌入同步组件。要在旧版 Mate 直接显示同一对话，需要把下面的组件接入该版本的会话仓库、任务列表和发送入口。无权访问的旧数据不会自动出现在新会话中。

## 原生协议及历史接入

同步组件在 mobile/personal-agent/src/dev/wind/mate/sync/MateSync.java。原生 Mate 通过 Transport 接回应用已有的配对 HTTPS 客户端、主机校验和 Bearer 认证。勿从其他应用读取凭据。Journal.apply 需把消息、按 task.id 覆盖的任务投影及游标写进同一事务，按电脑、agentId 和 seq 去重。可参考伴侣 Cache.java。回到前台和网络恢复时拉取，放入当前个人会话的同一时间线，不要重复调用手机本地模型。

| HTTP 路径 | 行为 |
| --- | --- |
| GET /api/v1/personal-agent/sync?after=0 | 返回 protocol=1、agentId、home、targets、version、paused、events、cursor、more。每次最多 100 项，more 为真立即继续，游标为最后已提交事件的 seq |
| POST /api/v1/personal-agent/commands | JSON 携带唯一 id、agentId、op。send 需 text，可选 sessionId、due 和 repeat，时间单位为 Unix 毫秒与间隔毫秒。cancel 需 taskId。返回 taskId，重试必须复用原始命令 |
| POST /api/v1/personal-agent/history | 已在管理页额外允许写历史的配对设备或本机可用。提交 agentId、source、records，单批 1 至 100 项且请求整体小于 64000 个字符。按 source、kind、id 去重。内容冲突为 409，批次整体回滚 |
| GET /api/v1/personal-agent/local | 仅允许本机读取设置和会话目录。配对设备不可用 |
| /api/v1/personal-agent/web/* | 独立伴侣与网页专用，采用临时邀请和可撤销的插件专属授权，不授予宿主管理能力 |

历史导入可由原生侧调用 MateSync.backfill，也可在桌面管理页选择下面格式的 JSON 文件。此为新约定格式，旧手机库需要按实际表结构映射。建议先用副本核对，再按时间先后导入。归档任务必须是 done、cancelled、failed、uncertain 中的一种，不能把历史任务作为待执行指令。导入文件按记录提交，可从中断处继续。不要导入令牌、密钥或不应同步的敏感内容。

~~~json
{
  "source": "my-mobile-mate-1",
  "records": [
    {"kind":"message","id":"m1","at":1767225600000,"role":"user","text":"记得本周整理笔记"},
    {"kind":"message","id":"m2","at":1767225601000,"role":"assistant","text":"收到"},
    {"kind":"task","id":"t1","at":1767225610000,"state":"done","text":"整理笔记","result":"已归档"}
  ]
}
~~~

## 复现

桌面插件是可直接加载的 ES 模块。Node 24、pnpm 11、Python 3 和 Linux 下可复现桌面测试。先按根目录锁文件安装并构建所依赖的 HarnessMate 宿主。UI 脚本需要能从 Node 加载 Playwright，HM_AGENT_BROWSER 指向可用的 Chromium 可执行文件。测试使用新的临时数据目录、随机端口、模拟驱动和本地网页。受限容器若禁止枚举网卡，仅在测试进程中将该列表视为空。

~~~bash
export TMPDIR="$PWD/../tmp"
mkdir -p "$TMPDIR" ../deliverables
ELECTRON_SKIP_BINARY_DOWNLOAD=1 pnpm install --frozen-lockfile
pnpm build
python3 scripts/personal-agent/pack.py ../deliverables
pkg=../deliverables/hm.plugin.personal-agent-1.0.0.zip
node scripts/personal-agent/integration.mjs "$pkg"
node scripts/personal-agent/ui.mjs "$pkg"
NODE_OPTIONS="--require=$PWD/scripts/personal-agent/cloud-test.cjs" HARNESSMATE_TEST_TMP="$TMPDIR" pnpm --filter @harnessmate/daemon exec vitest run tests/interaction.test.ts tests/plugin-inbox.test.ts tests/remote-control-security.test.ts tests/remote-tls-diagnostics.test.ts --maxWorkers=1 --minWorkers=1
~~~

Android 独立构建使用 Linux x86_64、Java 21、OpenSSL、curl、unzip 和 Python 3。prepare-tools.sh 下载校验 AAPT2、Android 35 平台、ECJ、D8 和签名工具。构建脚本生成本地测试签名，密钥请置于仓库之外妥善备份。不同密钥不能直接升级同包名 APK。脚本只编译伴侣和客户端，无法构建原项目。

~~~bash
export ANDROID_TEST_TOOLS="$TMPDIR/java"
export COMPANION_KEYS="$PWD/../private"
export APK_PATH="$PWD/../deliverables/Mate-Companion-1.0.0-local.apk"
bash mobile/personal-agent/prepare-tools.sh
bash mobile/personal-agent/build.sh
java -jar "$ANDROID_TEST_TOOLS/ecj.jar" -proc:none -1.8 -d "$ANDROID_TEST_TOOLS/jvm" -cp "$ANDROID_TEST_TOOLS/android-json.jar" mobile/personal-agent/src/dev/wind/mate/sync/MateSync.java mobile/personal-agent/test/LinkSmoke.java
node scripts/personal-agent/android.mjs "$pkg"
~~~

## Android 界面回环

从上面的宿主与 Android 工具构建完成后，在仓库根目录运行以下命令。第一次从 Maven Central 和 Google Maven 拉取约 540 MB 测试依赖，逐项校验 SHA-256。使用专用缓存目录，重复运行可离线复用。

~~~bash
export ROBO_TOOLS="$TMPDIR/robo"
bash mobile/personal-agent/test/activity.sh "$pkg"
~~~

脚本通过 ZIP 收件箱安装插件，在 Robolectric API 34 中运行伴侣的 MateActivity、Cache 和 MateSync 代码。测试依次操作配对页、历史、发送框、任务和断开按钮。在本地回环转发器上切断网络，离线发送并销毁重建 Activity，验证离线历史、恢复后的单次派发和回复、手机停止任务及桌面撤销连接。两端通过 HTTPS 通信。临时邀请只经测试进程的标准输入传递。

本项使用模拟模型与 JVM 上的 Android 框架。测试中只用临时 AES 密钥替代平台 Keystore 的取钥方法，运行伴侣实际的加解密和 SQLite 读写。测试文件不进入 APK。这个结果不覆盖真机安装、Android Keystore 实现、物理网络、原版 Mate 应用或真实模型。
