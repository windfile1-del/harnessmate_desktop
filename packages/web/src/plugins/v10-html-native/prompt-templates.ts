export interface PromptTemplate {
  id: string;
  title: string;
  category: 'review' | 'debug' | 'feature' | 'test' | 'docs' | 'custom';
  description: string;
  body: string;
  builtin?: boolean;
  updatedAt: number;
}

const STORAGE_KEY = 'hm.v10.prompt-templates.v1';

export const PROMPT_CATEGORIES: ReadonlyArray<readonly [PromptTemplate['category'], string]> = [
  ['review', '代码审查'],
  ['debug', '排错诊断'],
  ['feature', '功能设计'],
  ['test', '测试补全'],
  ['docs', '文档总结'],
  ['custom', '自定义'],
];

export const BUILTIN_PROMPT_TEMPLATES: readonly PromptTemplate[] = [
  {
    id: 'builtin-code-review',
    title: '深度代码审查（风险优先）',
    category: 'review',
    description: '按 P0/P1/P2 优先级排查当前改动或目标文件的安全、边界条件与性能隐患。',
    body: '请审查项目 {{workspace}}（分支 {{branch}}）中 {{target}} 的代码：\n1. 按 P0（阻断/安全）/ P1（缺陷/边界）/ P2（可维护性）分级列出问题，并附精确文件名与行号；\n2. 指出潜在并发、空值或资源泄漏风险；\n3. 给出最小可行的修复建议，先不要直接修改文件。',
    builtin: true,
    updatedAt: 1700000000000,
  },
  {
    id: 'builtin-root-cause',
    title: '根因定位与最小修复',
    category: 'debug',
    description: '针对报错现象先复现与追踪调用链，提出最小侵入修复方案并补回归测试。',
    body: '在项目 {{workspace}} 中遇到了以下问题：\n{{symptom}}\n\n请按步骤处理：\n1. 定位根本原因与涉及的文件/函数；\n2. 说明触发路径与影响范围；\n3. 实施最小改动修复，并补充一条回归测试验证修复生效。',
    builtin: true,
    updatedAt: 1700000000000,
  },
  {
    id: 'builtin-unit-tests',
    title: '补齐关键单测与边界用例',
    category: 'test',
    description: '为指定模块设计正常路径、异常路径与边界条件单元测试并运行验证。',
    body: '请为 {{target}} 编写或完善单元测试：\n- 覆盖核心正常路径、空/非法输入、错误恢复与关键边界条件；\n- 遵循项目现有测试框架与目录规范；\n- 运行测试并汇报最终通过结果与覆盖要点。',
    builtin: true,
    updatedAt: 1700000000000,
  },
  {
    id: 'builtin-arch-plan',
    title: '新功能实现方案（先设计后编码）',
    category: 'feature',
    description: '先输出清晰的设计方案、接口改动与验证计划，确认后再进入实现。',
    body: '我们需要在 {{workspace}} 中实现新功能：{{goal}}\n\n请先输出简洁的工程方案（暂不改代码）：\n1. 涉及的模块边界与数据流；\n2. 新增或变更的接口/状态；\n3. 潜在回归风险与验证清单。',
    builtin: true,
    updatedAt: 1700000000000,
  },
  {
    id: 'builtin-pr-summary',
    title: '变更摘要与 PR 说明',
    category: 'docs',
    description: '读取当前 Git 改动，生成结构化的变更背景、核心改动与验证记录。',
    body: '请检查项目 {{workspace}}（分支 {{branch}}）当前的 Git diff 与最近提交，生成一份面向团队审阅的变更说明：\n- 改动背景与目标\n- 核心改动清单（按模块分组）\n- 测试与验证结果\n- 风险点与回滚说明',
    builtin: true,
    updatedAt: 1700000000000,
  },
  {
    id: 'builtin-perf-audit',
    title: '性能热点与内存排查',
    category: 'debug',
    description: '分析指定模块的渲染、I/O 或 SQL 查询热点，给出可量化的优化建议。',
    body: '请对 {{target}} 进行性能审计：\n1. 找出重复渲染、阻塞 I/O、N+1 查询或大对象拷贝；\n2. 估算每项优化收益与改造复杂度；\n3. 优先实施高收益低风险优化并对比结果。',
    builtin: true,
    updatedAt: 1700000000000,
  },
];

export function extractTemplateVariables(body: string): string[] {
  const seen = new Set<string>();
  const vars: string[] = [];
  for (const match of body.matchAll(/\{\{\s*([a-zA-Z0-9_\u4e00-\u9fff-]+)\s*\}\}/g)) {
    const name = match[1]?.trim();
    if (name && !seen.has(name)) {
      seen.add(name);
      vars.push(name);
    }
  }
  return vars;
}

export function renderPromptTemplate(body: string, values: Readonly<Record<string, string>>): string {
  return body.replace(/\{\{\s*([a-zA-Z0-9_\u4e00-\u9fff-]+)\s*\}\}/g, (full, rawKey: string) => {
    const key = rawKey.trim();
    const val = values[key];
    return val !== undefined && val.trim() !== '' ? val : full;
  });
}

export function loadCustomPromptTemplates(): PromptTemplate[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is PromptTemplate =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof item.id === 'string' &&
        typeof item.title === 'string' &&
        typeof item.body === 'string',
    );
  } catch {
    return [];
  }
}

export function saveCustomPromptTemplates(items: readonly PromptTemplate[]): boolean {
  try {
    const clean = items.filter((item) => !item.builtin).slice(0, 80);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(clean));
    return true;
  } catch {
    return false;
  }
}

export function listAllPromptTemplates(): PromptTemplate[] {
  const custom = loadCustomPromptTemplates();
  return [...custom, ...BUILTIN_PROMPT_TEMPLATES];
}
