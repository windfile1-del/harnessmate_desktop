# 插件开发与热重载

使用正式桌面版或便携版时，直接在插件管理中关联自己的目录即可。参见[桌面版插件自定义](desktop-plugin-customization.md)。下文的开发启动器用于监听 HarnessMate 仓库源码。

## 开发桌面

双击仓库根目录的 `Start-HarnessMate-Dev.cmd`，或在仓库根目录运行 `pnpm dev:plugins`。
这等价于 `Start-HarnessMate.cmd --watch-plugins`。保留终端窗口查看构建结果。

启动器默认沿用现有数据目录、组合、绑定和插件启用状态。同端口已运行的桌面会阻止第二个实例启动。需要并行调试时，可以在独立 PowerShell 窗口使用隔离目录和另一个空闲端口。

```powershell
$env:HARNESSMATE_DATA_DIR = 'D:\HarnessMate\tmp\desktop-dev-data'
$env:HARNESSMATE_PORT = '4791'
.\Start-HarnessMate-Dev.cmd
```

新目录会使用初始配置，不会复制已有账号、会话或工作区。调试自己的组合时，在会话结束后从托盘退出旧版，再用默认数据目录启动开发桌面。

启动器检查构建指纹，首次启动、产物缺失或源码变化时可能执行 `pnpm build`。普通源码启动和便携版不监听仓库。开发桌面启动后，宿主从本次运行的独立副本加载预装插件。后续更新不改动已发布的 EXE 或用户安装目录。

| 修改位置 | 处理方式 |
| --- | --- |
| `packages/web/src/plugins` 下已有的 Vite 插件 | 按 UI 构建配置生成该插件的页面和模块 |
| `packages/web/src/components` | 保守重建所有已登记的 UI 插件 |
| `packages/daemon/src` 中进入插件构建图的文件 | 根据 esbuild 输入清单找出所有受影响的插件 |
| `packages/hm-cli/src` | 同步生成 HM 引擎和 worker |
| `plugins/bundled/<已有 ID>` 下的原生脚本、清单和静态资源 | 复制到新目录，校验后切换。生成文件应改其上游源码 |
| 独立第三方插件 | 用插件工坊关联开发目录，已有 DevMode 继续负责监听和回退 |
| 内核、Electron、preload、公共契约、发行组合、构建配置和新增预装 ID | 重新启动源码桌面，必要时使用 `--rebuild`，无需制作便携版 |

同一次编辑涉及多个插件时，等所有产物生成后一起提交。默认会话运行时有活跃轮次时，切换延后。编译失败保留原运行版本。候选激活后若原有活动实例无法恢复 ACTIVE，宿主尝试切回上一个版本。修正代码再次保存即可重试。回退只覆盖插件代码，不能撤销数据库迁移或已经执行的外部动作。不同版本使用独立目录，普通重扫使用内容摘要区分进程内入口。更新整个布局会重新挂载界面，插件应自行持久化需要保留的视图状态。

开发构建只接收本次启动目录中的已有预装 ID，执行模式必须保持一致。仅在可信源码仓库运行。普通安装、开发目录关联、权限确认和安全模式继续使用各自原有规则。

## 在 V10 中提供多个独立入口

在 `contributes.slots` 中分别声明入口，无需修改工作台或增加插件 ID 分支。以下示例将一个完整页面放到侧栏，同时在输入区提供一个独立按钮。

```json
{
  "contributes": {
    "slots": [
      { "slot": "workspace.pages", "id": "notes", "title": "项目笔记", "key": "sidebar", "ui": "ui/notes.html" },
      { "slot": "composer.actions", "id": "insert", "title": "插入笔记", "ui": "ui/insert.html" }
    ]
  }
}
```

- `workspace.pages` 的 `key` 取 `sidebar`、`appbar` 或 `composer` 时，额外在侧栏、顶栏或输入栏提供直达页面的按钮。其他值保持工作页原有行为。
- `sidebar.tools`、`composer.actions`、`composer.traits` 和 `statusbar.items` 各自显示按钮。点击后在当前位置打开该插件面板。V10 将状态项放在顶栏连接状态旁。
- `inspector.tabs` 可以在会话检查面板提供独立页签。禁用插件后，挂载的入口随插槽注销。

## 让插件自行定义业务接口

同一个插件的前后端可用 `ctx.routes.register` 与 `bridge.requestPluginRoute` 通信。跨插件协作可以提供自己的命名空间服务，例如在清单 `provides` 中声明 `acme.notes.v1`，在插件入口中注册：

```js
ctx.provide('acme.notes.v1', {
  format: (title) => String(title).trim()
}, { version: '1.0.0' });
```

调用方页面用可信模块的 `bridge` 或沙箱的 `window.harnessMate` 发起调用。

```js
const { value } = await bridge.services.call('acme.notes.v1', 'format', ['笔记'], {
  versionRange: '^1.0.0',
  allowSingleCandidate: true
});
```

已有显式实例、作用域、依赖和组合绑定优先。无绑定时，只有一个兼容的自定义服务才会自动选中。多个候选仍需指定实例或绑定。平台契约、内部服务、工作区和会话权限不会因此开放。
