# Study Mate for HarnessMate Desktop

## 安装和连接

本地笔记需要包含本地文件夹桥接的 HarnessMate 桌面版。0.6.1 便携版可通过工作区写入权限直接导入 Markdown。新建和自动保存现有笔记需要桌面版提供 `localFolder.write`。

1. 在 HarnessMate 打开「插件中心」，选择解压后的插件发行目录。预览、安装或升级并启用 `hm.plugin.study-mate`。
2. 点开左侧「Study Mate」→「选择本地笔记库」，选中 Study Mate 或 Obsidian 实际存放 Markdown 的文件夹。Study Mate 默认使用 `D:\StudyMateData\vault`。首次选定后会记住路径，打开笔记时直接从磁盘读取。也可以从会话输入区的「学习笔记」选择目录。读笔记无需配对、开启平板连接或运行 Study Mate。
3. 如需视频分析，在「工作区授权」的「全局权限」中授权 `storage:plugin`。在 Study Mate 桌面版打开「平板连接」，开启服务并显示配对二维码。
4. 在 HarnessMate 的「视频分析」页选择「用摄像头扫码」，对准另一台设备上显示的二维码。同一台电脑上可选择二维码截图文件，或把截图粘贴进视频配对区域。手动填写仍可在「手动输入连接信息」中使用。扫码后回到 Study Mate 批准名为「HarnessMate · Study Mate 插件」的设备。
5. Study Mate 重启或连接地址改变后，在视频页点「更新连接地址」，填写 Study Mate「平板连接」显示的新 IPv4 地址和端口。插件会使用原配对证书验证服务器，并保留已有任务记录。

后台视频分析使用 Study Mate 桌面版提供的 v1 平板连接服务，运行期间需要保持该服务在线，并使用 Study Mate 自己配置的模型和视觉工具。

## 使用

- **自动切换**。点击左侧「Study Mate」时，如果 Study Mate 已打开支持的课程视频，或插件有正在进行的分析，就进入「视频分析」并选中相应课程。其它情况下进入「笔记阅读」。也可随时手动切换页签。会话输入区的「学习笔记」→「打开 Study Mate」始终直接进入笔记页。
- **笔记阅读**支持可展开的文件夹目录、全部/标题/正文检索、标签式多篇笔记、阅读历史、大纲跳转、阅读/分栏/源码模式，以及本机 Markdown 新建、导入、编辑自动保存和冲突保护。支持公式、表格、内部链接、本地图片、复制和下载。
- **导入笔记**。点击笔记库的「导入」，可同时选择多个 UTF-8 `.md` 文件。单篇上限 2 MiB。已有同名笔记会保留，界面会报告跳过的文件。提供 `localFolder.write` 的桌面版会将文件保存到已选笔记库的根目录。
- **在 0.6.1 上首次导入**。如果笔记库未注册为工作区，点击插件提示旁的「将笔记库添加为工作区」。在插件中心打开 Study Mate 的「工作区授权」，选择对应笔记库工作区并勾选 `fs:workspace:write`。返回 Study Mate 后重新导入，文件会直接保存到笔记库内本次新建的「导入 日期 标识」目录，原文件名保留。新权限只用于旧版导入，读笔记仍无需配对或授予写入权限。升级后，插件中心可能要求重新确认已有的会话或视频权限。
- **把笔记添加给模型**。在任意已打开的 HarnessMate 会话输入区点「学习笔记」。检索并选择笔记，选中文字后可插入当前草稿，也可把整篇 Markdown 作为附件加入。未选择文字时会尝试插入全文，草稿超出 12,000 字符时可以改用附件。会话提供方按其常规附件能力向模型提供文件。
- **视频分析**。在 Study Mate 打开过一个本地视频或 B 站课程后，回到插件刷新课程，选择起止时间和补充问题。单次片段最多 120 秒。任务提交后可以离开页面，返回可查看进度、取消和复制结果。每项分析在 Study Mate 新建独立对话，双方共用 Study Mate 当前的模型运行能力。如果 Study Mate 的对话已切走，可在任务列表点「取回结果」。
- 分析结果显示课程工具调用记录。模型未返回可确认的取证记录时，任务会标为「取证不足」。模型是否读到画面、字幕或转写，取决于源视频的可用证据和模型配置。

## 构建和验证

从 HarnessMate 仓库根目录运行 `node scripts/build-study-mate-plugin.mjs D:/study-mate`。生成的安装目录位于 `release/study-mate/hm.plugin.study-mate`，包含阅读器运行资源和第三方许可证。构建使用 Study Mate 现有依赖。将整个发行目录一起分发。

`node scripts/study-mate-plugin-smoke.mjs D:/study-mate` 使用已构建的 HarnessMate Daemon、Web、Electron preload 和 Study Mate Electron，在 HarnessMate 的 D 盘临时目录启动隔离实例。使用本地受控模型，验证独立入口、自动切换、未配对时的本地笔记阅读、会话草稿及附件、二维码识别和真实 TLS 配对、视频抽帧与任务生命周期。二维码解码使用随包附带的 jsQR 1.4.0，许可见 `ui/vendor/jsQR.LICENSE`。

后端通过 HarnessMate 公开的沙箱插槽与实例存储接口管理运行和数据。Study Mate 的设备凭据存储在该插件实例的本地存储中，只用于证书校验通过的 Study Mate HTTPS 接口。聊天集成使用 `chat.view.v1` 和 `session.attachments.v1`。在 Study Mate 中撤销配对设备可使其凭据失效。
