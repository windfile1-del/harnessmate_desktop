export interface PluginForgeSkill {
  id: string;
  name: string;
  summary: string;
  guidance: string;
}

export const PLUGIN_FORGE_SKILLS: readonly PluginForgeSkill[] = [
  {
    id: 'v4-manifest-contract',
    name: 'V4 清单与契约规范',
    summary: 'apiVersion 4、最小权限声明与标准插件 ID',
    guidance: [
      '- 必须输出 `harnessmate-plugin.json`，设置 `"apiVersion": 4`、`"engines": { "pluginApi": "^4.0" }`、唯一 `"id": "user.<slug>"`（仅小写字母/数字/短横线）、`"name"`、`"description"`、semver `"version"`（如 `"1.0.0"`）。',
      '- 不要抢占 `core.` 或 `broken.` 前缀；不要覆盖核心保留服务（auth/permissions/remote/mcpHub/session-kernel/failover/harness）。',
      '- 仅声明实际需要的最小权限（如需要持久化数据才声明 `"storage:plugin"`）。',
    ].join('\n'),
  },
  {
    id: 'ui-slots-and-liquid-glass',
    name: 'UI 插槽与液态玻璃视觉',
    summary: 'workspace.pages / inspector.tabs 与宿主 CSS 变量自适应',
    guidance: [
      '- 独立功能页/工具箱优先使用 `contributes.slots` 的 `"slot": "workspace.pages"`（支持一键直达全屏体验），会话伴随面板使用 `"slot": "inspector.tabs"`，底部状态条使用 `"statusbar.items"`。',
      '- HTML 面板直接复用宿主注入的液态玻璃 CSS 变量：`var(--bg-canvas)`、`var(--bg-surface)`、`var(--bg-elevated)`、`var(--text-primary)`、`var(--text-secondary)`、`var(--text-muted)`、`var(--accent-indigo)`、`var(--accent-emerald)`、`var(--accent-star)`、`var(--accent-rose)`、`var(--border-hairline)`、`var(--lg-surface)`、`var(--lg-border)`，确保明暗与 4 套液态主题原生融合。',
      '- 所有样式和脚本必须为本地内联或同包相对文件，绝对不要引入外部 CDN（`https://...`）脚本或字体链接。',
    ].join('\n'),
  },
  {
    id: 'csp-and-static-audit',
    name: '零失败 CSP 与静态审计技能',
    summary: '无内联事件处理器、无危险 API、纯本地脚本',
    guidance: [
      '- HTML 中绝对禁止使用内联事件属性（如 `onclick="..."`、`onchange="..."`、`href="javascript:..."`），必须全部在 `<script>` 内使用 `document.getElementById(...).addEventListener(...)` 绑定。',
      '- 绝对禁止调用 `eval()`、`new Function()`、`child_process`、`worker_threads`、`node:vm`、`rmSync`、`process.binding`。',
      '- 不要在代码字符串或注释中写入未声明 `net:<host>` 权限的 `https://...` 外链地址（否则会触发静态安全审计拦截）。',
    ].join('\n'),
  },
  {
    id: 'bridge-and-hot-reload',
    name: '宿主桥接与热加载持久化',
    summary: 'window.harnessMate 桥接 + index.mjs 存储/RPC',
    guidance: [
      '- 前端面板通过 `window.harnessMate` 与宿主交互：`harnessMate.toast(title, body, kind)`、`harnessMate.sendToPlugin(payload)`、`harnessMate.setDraft(text)`、`harnessMate.onTheme(cb)`、`harnessMate.onContext(cb)`、`harnessMate.navigate(req)`。',
      '- 若插件需要持久化数据或后台逻辑，添加 `"main": "index.mjs"` 并导出 `export function apply(ctx) { ... }`；使用 `ctx.storage.plugin.get/set` 保存状态，通过 `ctx.slots.register({ slot, id, onMessage })` 响应前端 `sendToPlugin` 请求。',
      '- 所有热重载均由 HarnessMate 插件工坊自动完成：打包、写入开发目录、开发模式关联、授予基础权限、启用并热加载，无需在文档中要求用户手动操作命令行。',
    ].join('\n'),
  },
];

export function buildPluginForgeSkillsPrompt(): string {
  return [
    '# HarnessMate Plugin Forge Skills（插件开发专属技能包）',
    ...PLUGIN_FORGE_SKILLS.map(
      (skill, idx) => `## Skill ${idx + 1}: ${skill.name} (${skill.id})\n${skill.guidance}`,
    ),
  ].join('\n\n');
}

export const pluginDevelopmentBrief = `
[HarnessMate · 专属插件开发模式]
当前处于 HarnessMate 插件工坊专属开发模式。请严格遵循以下 Skills 规范编写或迭代 V4 插件，产物将由插件工坊自动完成校验、打包、安装、授权与热加载。

${buildPluginForgeSkillsPrompt()}
[插件开发模式结束]`.trim();
