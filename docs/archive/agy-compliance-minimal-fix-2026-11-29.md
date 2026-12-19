# AGY 最小修复记录（2026-11-29）

## 基准与范围

- 基准：B6 b4f6904d438b9ecd7f9e4806c03969577ec763cd。
- 修复分支：codex/fix-agy-compliance；复用 D:/HarnessMate/b6-w3-kernel。
- 原 main 的未提交改动保留；不合并 main，不修改 B6 原交付分支。
- 依据：[审查报告](agy-compliance-review-2026-11-29.md)。本次是代码层最小修复，不代表取得 Google 授权。

## 已实现

1. AGY 用量 hook 只返回已缓存身份与空额度窗口，不再解析 CLI 路径、读取凭据或启动额度子进程。用量服务仍按原逻辑提供本地会话/token 聚合。
2. 聊天 /usage、原生 queryUsage 和 ecosystem opt-in usage 均转为本地说明或明确不可执行结果；低层 inspect /usage 与辅助 CLI /usage、/quota 在启动进程前拒绝。Skills 查询不受影响。
3. 原生命令服务不再把缺省来源补成 human_direct、不再信任 JSON 的 verifiedByHost，也不允许调用方 driverId 将 AGY 伪装成其他驱动。个人 OAuth 即使配置 permissive 仍检查原始运行时证明。
4. 本地命令路由显式创建并传递证明到 peer service 和底层 command port；router 移除无来源时默认铸造 human_direct 的回落。原有绑定代次、幂等、能力门控继续执行。
5. 账号看板说明 AGY 仅有本地统计，避免把未查询额度误报为退出登录；更正“手动切换即合规”的文案；自定义 Agents 设置加入较高费率和上游特定模型约四倍实测提示。
6. 默认 ACP 参数、普通聊天、历史导入、审批、被动 usage 事件、其他厂商额度服务保持原流程。

## 本次不改动

- SSH 文件凭据隔离兼容路径：尚缺上游确认，不在最小修复中替换或迁移用户登录。
- 不增加新的全局插件权限或隔离框架。原始 runtime proof 防止公共 JSON 自证，不能保证阻止拥有任意宿主代码执行能力的受信任插件。
- 不重做多账号产品，不宣称已阻止所有人工账号池操作；现有自动 failover 阻断保留。
- 不对 Google 所有版本和模型承诺固定四倍；不伪装客户端以解锁第三方模型。
- 不运行真实账号登录、额度或模型请求，不打包新 EXE。

## 验证

- 完整 pnpm build 通过；最终后端源码的 pnpm --filter @harnessmate/daemon build 再次通过，29 个捆绑插件运行入口与 developer-tools 构建审计通过。Vite 仅有既有的大 chunk 提示。未生成新 EXE。
- pnpm typecheck、pnpm contracts:check 均通过。
- 离线回归覆盖 26 个测试文件、172 项用例：pnpm --filter @harnessmate/daemon exec vitest run agy- adapters-acp usage-failover 首轮 171/172 通过。新增 HTTP 测试将顶层 code 误写为 error.code，修正断言后单独重跑整个 b4-w1-agy-plugin-group.test.ts，5/5 通过，前述唯一失败已关闭；未用跳过或删除用例处理。
- 新增 agy-compliance.test.ts 的 4 项用例通过：多账号强制刷新零额度 CLI/凭据读取，/usage 与 /quota 拦截，opt-in usage executor 零调用，以及缺失/伪造/序列化/自动化来源拒绝而原始用户来源保留。
- 既有模拟 OAuth 登录、会话新建/续接/取消、Skills 查询、原生审批与工作流、历史协议回放、用量故障转移和外部 AGY 插件替换回归通过。这些是模拟 CLI / 离线回放结果，不代表真实云端授权或计费验证。
- 重建前曾因旧动态插件产物出现集成失败；上述结果均使用重建后的插件。初轮内部 provenance 参数类型和旧文案断言已修正。
- git diff --check 通过。临时目录为 D:/HarnessMate/b6-w3-kernel/node_modules/.cache/agy-compliance。

## 交付与回退

- 源码与两份审查/修复记录提交至独立分支 codex/fix-agy-compliance；不合并 main，不推进原 B6 交付分支。
- 本次没有数据库结构或凭据迁移。需要回退时可切回原 B6 固定提交 b4f6904d438b9ecd7f9e4806c03969577ec763cd 并按项目流程重新构建；回退会恢复旧的额度查询与来源认证行为，应明确承担对应风险。
- 原 main 工作树既有未提交文件保留。真实账号、Google 授权、精确费率及 SSH 隔离兼容支持方式仍未验证。
