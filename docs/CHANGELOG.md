# HarnessMate Desktop — 变更日志索引

> 本文件**只做按月分片索引**（保持 ≤ 50 行），避免长期迭代后上下文膨胀。新增功能或修复 Bug 时，请写入当月分片 `docs/changelog/YYYY-MM.md`；跨月时新建文件并在下表顶部补一行链接。

## 月度分片

| 月份 | 文件 | 摘要 |
| --- | --- | --- |
| 2026-12 | [changelog/2026-12.md](changelog/2026-12.md) | AGY 插话竞态修复、Fast 模式开关、插件热更新、Codex 多账号 OAuth、HM CLI、Blue V10 与打包基线 |

## 条目格式（每条 ≤ 3 行）

```markdown
- `YYYY-MM-DD` **[feat|fix|chore|docs] <范围/插件ID>**：简述改动与原因；涉及 `<关键路径>`；验证 `<测试/构建/发布版本>`。
```

- 不粘贴大段终端输出、diff 或排查过程；详细设计超过 ~20 行时另建专题文档并登记到 [INDEX.md](INDEX.md)。
- 若修复了 [KNOWN-ISSUES.md](KNOWN-ISSUES.md) 中的条目，必须在同一改动中将其删除。
