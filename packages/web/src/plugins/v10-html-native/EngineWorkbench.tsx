import { useMemo, useState } from 'react';
import type { GitStatusSummary, HarnessInfo, Session, SessionTaskState } from '@harnessmate/protocol';
import type { TrustedModulePageBridge } from '../../slots/TrustedPluginModuleHost';
import type { PublicSlotItemSummary } from '../../slots/surface-mounter';
import { Icon } from './blue-ui';
import { EngineLogo } from './brand-icons';
import type { DeskApp } from './desk-types';
import { formatCliModelFallbackLabel, getCliEngineProfile } from './engine-profiles';
import type { LiveToolActivity, Message, Run } from './RoomProjection';
import { sessionUrl, useInspection, type InspectView } from './RoomInspector';
import { MountedPage } from './WorkspacePages';

export type StageMode = 'chat' | 'workbench';

export interface EngineStageTab {
  id: string;
  label: string;
  /** Optional hint to filter/focus a specific section inside the workbench */
  section?: 'overview' | 'diff' | 'rules' | 'activity';
}

export interface EngineWorkflowCard {
  id: string;
  title: string;
  badge: string;
  desc: string;
  /** Prompt or slash command inserted/sent when clicked */
  prompt: string;
  isSlash?: boolean;
}

export interface EngineWorkbenchSpec {
  kind: string;
  studioTitle: string;
  tagline: string;
  accent: string;
  accentSoft: string;
  /** Native slot key if this engine ships an external full-stage UI plugin */
  pluginSlotKey?: string;
  stageTabs: readonly EngineStageTab[];
  quickSlash: readonly string[];
  workflows: readonly EngineWorkflowCard[];
  contextFileHint: string;
}

const SPECS: Record<string, EngineWorkbenchSpec> = {
  agy: {
    kind: 'agy',
    studioTitle: 'Antigravity 工作台',
    tagline: '原生 Swarm 蜂群 · 子代理轨迹 · Teamwork / Boost 编排',
    accent: '#6366f1',
    accentSoft: 'rgba(99,102,241,0.13)',
    pluginSlotKey: 'agy-native-runtime',
    stageTabs: [
      { id: 'swarm', label: 'Swarm 蜂群' },
      { id: 'subagents', label: '子代理' },
      { id: 'teamwork', label: 'Teamwork' },
      { id: 'boost', label: 'Boost' },
      { id: 'tasks', label: 'Goal / 定时' },
      { id: 'runtime', label: '全功能工作台' },
    ],
    quickSlash: ['/swarm', '/teamwork', '/boost', '/plan'],
    workflows: [
      { id: 'swarm', title: '启动 Swarm 蜂群', badge: '/swarm', desc: '拆分多 Worker 并行协同与共享黑板。', prompt: '/swarm ', isSlash: true },
      { id: 'teamwork', title: 'Teamwork 协作', badge: '/teamwork', desc: '多阶段访谈、规划与里程碑推进。', prompt: '/teamwork ', isSlash: true },
      { id: 'boost', title: 'Boost 深度实现', badge: '/boost', desc: '实现、自我挑战与回归验证闭环。', prompt: '/boost ', isSlash: true },
      { id: 'goal', title: 'Goal 目标推进', badge: '/goal', desc: '持续执行直到所有验收条件达成。', prompt: '/goal ', isSlash: true },
    ],
    contextFileHint: '.agents/rules · GEMINI.md',
  },
  codex: {
    kind: 'codex',
    studioTitle: 'Codex 桌面工作台',
    tagline: '计划清单 · 代码审阅 · 子代理 Rollout · Worktree 与 MCP',
    accent: '#10a37f',
    accentSoft: 'rgba(16,163,127,0.13)',
    pluginSlotKey: 'codex-activity',
    stageTabs: [
      { id: 'overview', label: '计划 / 目标' },
      { id: 'review', label: '代码审阅' },
      { id: 'agents', label: '子代理' },
      { id: 'threads', label: '线程 / Worktree' },
      { id: 'ecosystem', label: '技能 / MCP' },
    ],
    quickSlash: ['/plan', '/goal', '/skills', '/compact'],
    workflows: [
      { id: 'plan', title: '切换 Plan 模式', badge: '/plan', desc: '先制定清晰方案，再落地代码改动。', prompt: '/plan ', isSlash: true },
      { id: 'goal', title: '设定持续目标', badge: '/goal', desc: '跟踪目标完成度并自动验证。', prompt: '/goal ', isSlash: true },
      { id: 'review', title: '本地变更审阅', badge: 'Review', desc: '检查当前分支未提交修改与潜在缺陷。', prompt: '请审查当前工作区的全部未提交代码改动，按严重程度列出问题与修复建议。' },
      { id: 'compact', title: '压缩上下文', badge: '/compact', desc: '释放上下文窗口并保留核心状态。', prompt: '/compact ', isSlash: true },
    ],
    contextFileHint: 'AGENTS.md · ~/.codex/skills',
  },
  claude: {
    kind: 'claude',
    studioTitle: 'Claude Code 工作台',
    tagline: 'CLAUDE.md 记忆上下文 · 深度架构规划 · 代码审查与精准压缩',
    accent: '#d97757',
    accentSoft: 'rgba(217,119,87,0.14)',
    stageTabs: [
      { id: 'overview', label: 'Claude 工作台', section: 'overview' },
      { id: 'diff', label: '代码审查 Diff', section: 'diff' },
      { id: 'rules', label: 'CLAUDE.md / 技能', section: 'rules' },
      { id: 'activity', label: '工具与推理', section: 'activity' },
    ],
    quickSlash: ['/plan', '/compact', '/goal', '/skills'],
    workflows: [
      { id: 'plan', title: '架构规划 (Plan)', badge: '/plan', desc: '只读分析代码结构并输出分步实施蓝图。', prompt: '/plan ', isSlash: true },
      { id: 'review', title: 'PR 级代码审查', badge: 'Review', desc: '聚焦边界条件、安全性与性能回归逐行审阅。', prompt: '请以资深工程师视角审查当前工作区的全部改动，重点排查边界条件、并发风险和回归隐患。' },
      { id: 'claude-md', title: '维护 CLAUDE.md', badge: 'Memory', desc: '总结当前仓库构建命令、约束与架构约定。', prompt: '请检查当前项目的 CLAUDE.md（如不存在则起草建议），梳理关键目录、开发命令和代码规范。' },
      { id: 'compact', title: '上下文精准压缩', badge: '/compact', desc: '保留关键决策与已改文件，释放 Token 空间。', prompt: '/compact ', isSlash: true },
    ],
    contextFileHint: 'CLAUDE.md · .claude/skills',
  },
  deepseekharness: {
    kind: 'deepseekharness',
    studioTitle: 'DeepSeek 推理工作台',
    tagline: '深度思维链 (CoT) 推演 · DSH Profile / Patch · 验证闭环',
    accent: '#4d6bfe',
    accentSoft: 'rgba(77,107,254,0.14)',
    stageTabs: [
      { id: 'overview', label: '推理工作台', section: 'overview' },
      { id: 'activity', label: '思维链与步骤', section: 'activity' },
      { id: 'diff', label: '改动核验', section: 'diff' },
      { id: 'rules', label: '规则与技能', section: 'rules' },
    ],
    quickSlash: ['/plan', '/goal', '/compact', '/skills'],
    workflows: [
      { id: 'cot-plan', title: '深度推理规划', badge: 'CoT', desc: '先进行多方案权衡与根因推演，再动手修改。', prompt: '请先完整推演问题根因与备选架构方案，比较利弊并给出最小改动实现计划。' },
      { id: 'goal', title: '多步目标推进', badge: '/goal', desc: '持续执行编码与测试直到目标验证通过。', prompt: '/goal ', isSlash: true },
      { id: 'verify', title: '改动回归核验', badge: 'Verify', desc: '针对当前改动设计边界测试并运行校验。', prompt: '请针对当前所有改动编写/运行验证测试，确保无类型错误与回归问题。' },
      { id: 'compact', title: '压缩推理上下文', badge: '/compact', desc: '折叠历史思维链，保留当前任务真值。', prompt: '/compact ', isSlash: true },
    ],
    contextFileHint: 'DSH_HOME · --patch 覆盖配置',
  },
  hm: {
    kind: 'hm',
    studioTitle: 'HarnessMate 本地工作台',
    tagline: 'OpenAI 兼容端点 · 本地工具执行 · 多引擎无缝接力',
    accent: '#0ea5e9',
    accentSoft: 'rgba(14,165,233,0.14)',
    stageTabs: [
      { id: 'overview', label: 'HM 工作台', section: 'overview' },
      { id: 'activity', label: '工具调用轨迹', section: 'activity' },
      { id: 'diff', label: '改动审查', section: 'diff' },
      { id: 'rules', label: '规则与技能', section: 'rules' },
    ],
    quickSlash: ['/model', '/plan'],
    workflows: [
      { id: 'model', title: '切换本地/兼容模型', badge: '/model', desc: '动态切换当前会话的 OpenAI 兼容模型 ID。', prompt: '/model ', isSlash: true },
      { id: 'plan', title: '制定执行计划', badge: '/plan', desc: '梳理任务拆解与验收步骤。', prompt: '/plan ', isSlash: true },
      { id: 'scan', title: '快速定位代码', badge: 'Inspect', desc: '在当前工作区检索入口文件与核心调用链。', prompt: '请快速扫描当前工作区核心目录结构，定位关键入口与待处理问题。' },
      { id: 'handoff', title: '整理交接摘要', badge: 'Handoff', desc: '总结当前进展以便随时切换至其他 CLI 引擎接力。', prompt: '请总结目前已完成修改、未决事项与下一步验证计划，方便后续交接。' },
    ],
    contextFileHint: 'HM_BASE_URL · 本地工具集',
  },
  gemini: {
    kind: 'gemini',
    studioTitle: 'Gemini CLI 工作台',
    tagline: 'GEMINI.md 长上下文 · 工具链协同 · 规划与目标执行',
    accent: '#4285f4',
    accentSoft: 'rgba(66,133,244,0.14)',
    stageTabs: [
      { id: 'overview', label: 'Gemini 工作台', section: 'overview' },
      { id: 'rules', label: 'GEMINI.md / 技能', section: 'rules' },
      { id: 'diff', label: '代码改动', section: 'diff' },
      { id: 'activity', label: '工具轨迹', section: 'activity' },
    ],
    quickSlash: ['/plan', '/goal', '/skills', '/compact'],
    workflows: [
      { id: 'plan', title: '方案规划', badge: '/plan', desc: '结合 GEMINI.md 规范输出结构化实现计划。', prompt: '/plan ', isSlash: true },
      { id: 'repo-map', title: '全仓库上下文梳理', badge: 'Long Ctx', desc: '利用长上下文通读核心模块与依赖关系。', prompt: '请梳理当前仓库的整体架构、关键数据流以及核心模块职责。' },
      { id: 'goal', title: '目标闭环执行', badge: '/goal', desc: '按验收标准持续推进与测试。', prompt: '/goal ', isSlash: true },
      { id: 'compact', title: '压缩会话上下文', badge: '/compact', desc: '精简上下文以保持高响应速度。', prompt: '/compact ', isSlash: true },
    ],
    contextFileHint: 'GEMINI.md · ~/.gemini/settings.json',
  },
  qwen: {
    kind: 'qwen',
    studioTitle: 'Qwen Code 工作台',
    tagline: 'Qwen3-Coder 编程专精 · 代码库重构与单测生成',
    accent: '#7c3aed',
    accentSoft: 'rgba(124,58,237,0.14)',
    stageTabs: [
      { id: 'overview', label: 'Qwen 工作台', section: 'overview' },
      { id: 'diff', label: '代码改动', section: 'diff' },
      { id: 'activity', label: '工具轨迹', section: 'activity' },
      { id: 'rules', label: '规则与技能', section: 'rules' },
    ],
    quickSlash: ['/plan', '/goal', '/skills', '/compact'],
    workflows: [
      { id: 'plan', title: '编码方案规划', badge: '/plan', desc: '拆解功能模块与改动文件清单。', prompt: '/plan ', isSlash: true },
      { id: 'refactor', title: '代码重构与优化', badge: 'Refactor', desc: '消除冗余逻辑、提升类型安全与可读性。', prompt: '请分析当前目标模块的代码质量，提出并实施清晰、低风险的重构方案。' },
      { id: 'tests', title: '补齐单元测试', badge: 'Test', desc: '为新增或改动逻辑生成可运行的回归测试。', prompt: '请为当前改动补充关键边界条件的单元测试并执行验证。' },
      { id: 'compact', title: '压缩上下文', badge: '/compact', desc: '清理历史冗长输出并保留关键状态。', prompt: '/compact ', isSlash: true },
    ],
    contextFileHint: '~/.qwen/settings.json',
  },
  opencode: {
    kind: 'opencode',
    studioTitle: 'OpenCode 工作台',
    tagline: 'Build / Plan 双 Agent 模式 · 多模型提供方协同',
    accent: '#14b8a6',
    accentSoft: 'rgba(20,184,166,0.14)',
    stageTabs: [
      { id: 'overview', label: 'Build / Plan 工作台', section: 'overview' },
      { id: 'diff', label: '代码改动', section: 'diff' },
      { id: 'rules', label: '规则与技能', section: 'rules' },
      { id: 'activity', label: '工具轨迹', section: 'activity' },
    ],
    quickSlash: ['/plan', '/goal', '/skills', '/compact'],
    workflows: [
      { id: 'plan-mode', title: 'Plan 只读规划模式', badge: 'Plan', desc: '只分析代码与制定方案，不直接改写文件。', prompt: '/plan ', isSlash: true },
      { id: 'build-mode', title: 'Build 实施模式', badge: 'Build', desc: '按既定方案直接编写代码并执行测试验证。', prompt: '请进入 Build 实施阶段，按当前计划落地代码修改并运行验证。' },
      { id: 'review', title: '改动审查', badge: 'Diff', desc: '核对工作区所有修改文件并排查回归。', prompt: '请审查当前工作区全部改动，指出潜在 bug 与遗漏测试。' },
      { id: 'compact', title: '压缩上下文', badge: '/compact', desc: '总结当前对话释放上下文窗口。', prompt: '/compact ', isSlash: true },
    ],
    contextFileHint: 'opencode.json / opencode.jsonc',
  },
  copilot: {
    kind: 'copilot',
    studioTitle: 'GitHub Copilot 工作台',
    tagline: 'Git 分支与 PR 审查 · BYOK 模型协同 · 端到端修复',
    accent: '#8957e5',
    accentSoft: 'rgba(137,87,229,0.14)',
    stageTabs: [
      { id: 'overview', label: 'Copilot 工作台', section: 'overview' },
      { id: 'diff', label: 'Git / PR 审查', section: 'diff' },
      { id: 'rules', label: '指令与技能', section: 'rules' },
      { id: 'activity', label: '工具轨迹', section: 'activity' },
    ],
    quickSlash: ['/plan', '/goal', '/skills', '/compact'],
    workflows: [
      { id: 'pr-review', title: 'PR 级变更审阅', badge: 'PR Review', desc: '按 GitHub Pull Request 标准检查当前分支 diff。', prompt: '请按 GitHub PR 审查标准检视当前分支全部改动，给出分级意见和修复建议。' },
      { id: 'plan', title: '实现计划', badge: '/plan', desc: '先确认改动范围和验证用例。', prompt: '/plan ', isSlash: true },
      { id: 'fix-ci', title: '定位构建 / 测试失败', badge: 'CI Fix', desc: '分析报错日志并给出最小修复补丁。', prompt: '请检查当前仓库的类型检查与测试状态，定位并修复所有失败项。' },
      { id: 'goal', title: '目标推进', badge: '/goal', desc: '持续执行直到测试全部通过。', prompt: '/goal ', isSlash: true },
    ],
    contextFileHint: '.github/copilot-instructions.md · ~/.copilot',
  },
  kimicode: {
    kind: 'kimicode',
    studioTitle: 'Kimi Code 工作台',
    tagline: '超长上下文推理 · 跨文件深度分析与重构',
    accent: '#06b6d4',
    accentSoft: 'rgba(6,182,212,0.14)',
    stageTabs: [
      { id: 'overview', label: 'Kimi 工作台', section: 'overview' },
      { id: 'activity', label: '推理与工具', section: 'activity' },
      { id: 'diff', label: '代码改动', section: 'diff' },
      { id: 'rules', label: '规则与技能', section: 'rules' },
    ],
    quickSlash: ['/plan', '/goal', '/skills', '/compact'],
    workflows: [
      { id: 'deep-read', title: '长上下文跨文件分析', badge: 'Long Ctx', desc: '通读多个关联模块，梳理完整调用链与隐患。', prompt: '请通读当前任务涉及的全部核心文件，梳理完整调用链路和潜在问题。' },
      { id: 'plan', title: '架构规划', badge: '/plan', desc: '输出清晰、可验证的分步修改方案。', prompt: '/plan ', isSlash: true },
      { id: 'goal', title: '持续目标执行', badge: '/goal', desc: '按目标逐步实现并自测。', prompt: '/goal ', isSlash: true },
      { id: 'compact', title: '上下文压缩', badge: '/compact', desc: '保留关键推理结论，释放对话空间。', prompt: '/compact ', isSlash: true },
    ],
    contextFileHint: '~/.kimi/config.toml',
  },
  codebuddy: {
    kind: 'codebuddy',
    studioTitle: 'CodeBuddy 工作台',
    tagline: 'acceptEdits / plan / dontAsk 权限模式 · 工程化开发协同',
    accent: '#2563eb',
    accentSoft: 'rgba(37,99,235,0.14)',
    stageTabs: [
      { id: 'overview', label: 'CodeBuddy 工作台', section: 'overview' },
      { id: 'diff', label: '代码改动', section: 'diff' },
      { id: 'rules', label: '规则与技能', section: 'rules' },
      { id: 'activity', label: '工具轨迹', section: 'activity' },
    ],
    quickSlash: ['/plan', '/goal', '/skills', '/compact'],
    workflows: [
      { id: 'plan', title: 'Plan 方案设计', badge: '/plan', desc: '先输出设计方案与改动点确认。', prompt: '/plan ', isSlash: true },
      { id: 'impl', title: '代码实现与自测', badge: 'Code', desc: '完成功能编码并补充验证脚本。', prompt: '请按当前需求实现功能代码，并运行验证确认结果正确。' },
      { id: 'goal', title: '目标推进', badge: '/goal', desc: '持续执行直到验收项全绿。', prompt: '/goal ', isSlash: true },
      { id: 'skills', title: '查看可用技能', badge: '/skills', desc: '列出当前工作区可调用技能。', prompt: '/skills ', isSlash: true },
    ],
    contextFileHint: '~/.codebuddy/models.json',
  },
  goose: {
    kind: 'goose',
    studioTitle: 'Goose 工作台',
    tagline: 'Recipe 自动化任务 · 多 Provider / Extension 扩展协同',
    accent: '#f59e0b',
    accentSoft: 'rgba(245,158,11,0.14)',
    stageTabs: [
      { id: 'overview', label: 'Goose 工作台', section: 'overview' },
      { id: 'activity', label: '扩展与工具', section: 'activity' },
      { id: 'diff', label: '代码改动', section: 'diff' },
      { id: 'rules', label: '规则与技能', section: 'rules' },
    ],
    quickSlash: ['/plan', '/goal', '/skills', '/compact'],
    workflows: [
      { id: 'recipe', title: 'Recipe 任务编排', badge: 'Recipe', desc: '按可复用步骤清单自动执行检查与修改。', prompt: '请将当前任务拆解为可复用的 Recipe 执行步骤，逐步运行并汇报每步结果。' },
      { id: 'plan', title: '规划模式', badge: '/plan', desc: '先确认操作范围和工具调用计划。', prompt: '/plan ', isSlash: true },
      { id: 'goal', title: '目标推进', badge: '/goal', desc: '端到端完成并验证目标。', prompt: '/goal ', isSlash: true },
      { id: 'compact', title: '压缩上下文', badge: '/compact', desc: '释放会话历史占用。', prompt: '/compact ', isSlash: true },
    ],
    contextFileHint: '~/.config/goose/config.yaml',
  },
  kiro: {
    kind: 'kiro',
    studioTitle: 'Kiro Spec 工作台',
    tagline: '规范驱动开发：Requirements 需求 → Design 设计 → Tasks 实施',
    accent: '#9333ea',
    accentSoft: 'rgba(147,51,234,0.14)',
    stageTabs: [
      { id: 'overview', label: 'Spec 规范工作台', section: 'overview' },
      { id: 'diff', label: '代码改动', section: 'diff' },
      { id: 'rules', label: 'Steering 规则', section: 'rules' },
      { id: 'activity', label: '工具轨迹', section: 'activity' },
    ],
    quickSlash: ['/plan', '/goal', '/skills', '/compact'],
    workflows: [
      { id: 'req', title: '1. Requirements 需求规格', badge: 'Spec 1/3', desc: '梳理用户故事、验收标准与边界约束。', prompt: '请按 Kiro Spec 阶段 1（Requirements），先输出清晰的需求规格、验收标准（EARS 格式）与边界约束，待确认后再进入设计。' },
      { id: 'design', title: '2. Design 架构设计', badge: 'Spec 2/3', desc: '基于需求产出组件设计、接口与数据流。', prompt: '请按 Kiro Spec 阶段 2（Design），给出模块划分、关键接口变更与测试策略。' },
      { id: 'tasks', title: '3. Tasks 拆解实施', badge: 'Spec 3/3', desc: '将设计拆为可勾选任务并逐项编码验证。', prompt: '请按 Kiro Spec 阶段 3（Tasks），拆解可执行任务清单并按顺序实施与验证。' },
      { id: 'goal', title: '目标验收闭环', badge: '/goal', desc: '核对所有 Spec 验收项直至通过。', prompt: '/goal ', isSlash: true },
    ],
    contextFileHint: '.kiro/steering · .kiro/specs',
  },
  zcode: {
    kind: 'zcode',
    studioTitle: 'ZCode 工作台',
    tagline: 'ACP / App-Server 双协议 · 智能编码与核验工作区',
    accent: '#0891b2',
    accentSoft: 'rgba(8,145,178,0.14)',
    stageTabs: [
      { id: 'overview', label: 'ZCode 工作台', section: 'overview' },
      { id: 'diff', label: '代码改动', section: 'diff' },
      { id: 'activity', label: '工具轨迹', section: 'activity' },
      { id: 'rules', label: '规则与技能', section: 'rules' },
    ],
    quickSlash: ['/plan', '/goal', '/skills', '/compact'],
    workflows: [
      { id: 'plan', title: '实现方案规划', badge: '/plan', desc: '制定分步开发计划并确认影响面。', prompt: '/plan ', isSlash: true },
      { id: 'code', title: '代码实现与核验', badge: 'Build', desc: '完成功能编码并运行编译与测试。', prompt: '请完成当前需求的代码实现，并运行类型检查与测试确认无回归。' },
      { id: 'goal', title: '持续目标推进', badge: '/goal', desc: '持续执行直至验收完成。', prompt: '/goal ', isSlash: true },
      { id: 'compact', title: '上下文压缩', badge: '/compact', desc: '精简上下文保持响应敏捷。', prompt: '/compact ', isSlash: true },
    ],
    contextFileHint: '~/.zcode/v2/config.json',
  },
};

export function resolveEngineWorkbenchSpec(session?: Pick<Session, 'harnessKind' | 'harnessId'> | null, harness?: HarnessInfo | null): EngineWorkbenchSpec {
  const rawKind = (harness?.driverId ?? session?.harnessKind ?? harness?.kind ?? '').trim().toLowerCase();
  const normalized = rawKind === 'deepseek' ? 'deepseekharness' : rawKind;
  if (normalized && SPECS[normalized]) return SPECS[normalized]!;
  const idLower = (session?.harnessId ?? harness?.id ?? '').toLowerCase();
  for (const key of Object.keys(SPECS)) {
    if (idLower === key || idLower.startsWith(key + '-') || idLower.startsWith(key + '_')) return SPECS[key]!;
  }
  const title = harness?.displayName || session?.harnessId || 'CLI';
  return {
    kind: normalized || 'acp',
    studioTitle: `${title} 工作台`,
    tagline: harness?.protocolLabel || 'Agent Client Protocol · 自适应 CLI 工作区',
    accent: '#6366f1',
    accentSoft: 'rgba(99,102,241,0.13)',
    stageTabs: [
      { id: 'overview', label: '专属工作台', section: 'overview' },
      { id: 'diff', label: '代码改动', section: 'diff' },
      { id: 'rules', label: '规则与技能', section: 'rules' },
      { id: 'activity', label: '工具轨迹', section: 'activity' },
    ],
    quickSlash: ['/plan', '/goal', '/skills', '/compact'],
    workflows: [
      { id: 'plan', title: '方案规划', badge: '/plan', desc: '先梳理实施步骤与影响范围。', prompt: '/plan ', isSlash: true },
      { id: 'review', title: '代码改动审查', badge: 'Diff', desc: '审查当前工作区的全部改动。', prompt: '请审查当前工作区所有未提交改动，列出潜在问题与优化建议。' },
      { id: 'goal', title: '目标推进', badge: '/goal', desc: '持续执行并验证结果。', prompt: '/goal ', isSlash: true },
      { id: 'compact', title: '压缩上下文', badge: '/compact', desc: '释放上下文空间保留核心状态。', prompt: '/compact ', isSlash: true },
    ],
    contextFileHint: '工作区规则与技能',
  };
}

/**
 * Adaptive top bar inside the main Room interface: automatically transforms its accent,
 * label, main-stage workspace tabs, and quick slash chips for whichever backend CLI engine is active.
 */
export function EngineModeBar({
  spec,
  harness,
  session,
  stageMode,
  stageSubTab,
  readOnly,
  subagentCount,
  swarmMemberCount,
  onSelectChat,
  onSelectStageTab,
  onQuickSlash,
  onSwitchEngine,
}: {
  spec: EngineWorkbenchSpec;
  harness?: HarnessInfo;
  session: Session;
  stageMode: StageMode;
  stageSubTab: string;
  readOnly: boolean;
  subagentCount?: number;
  swarmMemberCount?: number;
  onSelectChat: () => void;
  onSelectStageTab: (tabId: string) => void;
  onQuickSlash: (cmd: string) => void;
  onSwitchEngine: () => void;
}) {
  return (
    <div
      className="v10-engine-stage-bar"
      data-testid="v10-engine-stage-bar"
      data-engine-kind={spec.kind}
      role="region"
      aria-label={`${spec.studioTitle}主界面自适应切换栏`}
    >
      <button
        type="button"
        className="v10-engine-badge-btn"
        title="点击切换后端 CLI 引擎，主界面将自动适配"
        onClick={onSwitchEngine}
      >
        <EngineLogo kind={harness?.kind ?? session.harnessKind} id={harness?.id ?? session.harnessId} size={13} />
        <span>{spec.studioTitle}</span>
        <Icon name="down" size={11} />
      </button>

      <div className="v10-engine-stage-tabs" role="tablist" aria-label="主界面视图模式">
        <button
          type="button"
          role="tab"
          aria-selected={stageMode === 'chat'}
          className={'v10-eng-tab' + (stageMode === 'chat' ? ' is-active' : '')}
          onClick={onSelectChat}
        >
          对话流
        </button>
        {spec.stageTabs.map((t) => {
          const active = stageMode === 'workbench' && stageSubTab === t.id;
          const count =
            t.id === 'subagents' || t.id === 'agents'
              ? subagentCount
              : t.id === 'swarm'
                ? swarmMemberCount
                : undefined;
          return (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={active}
              className={'v10-eng-tab' + (active ? ' is-active' : '')}
              onClick={() => onSelectStageTab(t.id)}
            >
              {t.label}
              {count && count > 0 ? ` (${count})` : ''}
            </button>
          );
        })}
      </div>

      {!readOnly && spec.quickSlash.length > 0 && (
        <div className="v10-agy-slash-quick">
          {spec.quickSlash.map((cmd) => (
            <button
              key={cmd}
              type="button"
              className="v10-agy-slash-chip"
              title={`填入 ${cmd} 指令`}
              onClick={() => onQuickSlash(cmd)}
            >
              {cmd}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

interface InstructionItem {
  name: string;
  relativePath: string;
  kind: 'rules' | 'skill';
  sizeBytes: number;
}

/**
 * Full-width main-stage dedicated workbench rendered directly inside Room's primary canvas
 * (NOT cramped in the right sidebar). Automatically switches between:
 *  - AGY Native Studio (embedded full-stage `hm.plugin.agy-workbench-default`)
 *  - Codex Desktop Studio (embedded full-stage `hm.plugin.codex-workbench`)
 *  - Dedicated native workspaces for Claude, DeepSeek, HM, Gemini, Qwen, OpenCode,
 *    Copilot, Kimi, CodeBuddy, Goose, Kiro, ZCode, and custom ACP CLIs.
 */
export function MainEngineWorkbench({
  app,
  bridge,
  session,
  harness,
  spec,
  stageSubTab,
  inspectorSlots,
  rows,
  runs,
  liveActivity,
  ledger,
  readOnly,
  onBackToChat,
  onFillPrompt,
  onOpenFile,
  onJumpStep,
  onOpenInspector,
}: {
  app: DeskApp;
  bridge?: TrustedModulePageBridge;
  session: Session;
  harness?: HarnessInfo;
  spec: EngineWorkbenchSpec;
  stageSubTab: string;
  inspectorSlots?: readonly PublicSlotItemSummary[];
  rows: readonly (Message | (Run & { kind: 'run' }))[];
  runs: readonly (Run & { kind: 'run' })[];
  liveActivity: { phase: string; thinkingText: string; activeTools: LiveToolActivity[] };
  ledger?: SessionTaskState;
  readOnly: boolean;
  onBackToChat: () => void;
  onFillPrompt: (text: string) => void;
  onOpenFile: (path: string, diff?: boolean, staged?: boolean) => void;
  onJumpStep: (stepId: string) => void;
  onOpenInspector: (next: InspectView) => void;
}) {
  const [refreshTick, setRefreshTick] = useState(0);
  const pluginSlot = spec.pluginSlotKey
    ? inspectorSlots?.find((item) => item.key === spec.pluginSlotKey)
    : undefined;

  // For AGY and Codex, mount their dedicated full-featured native studios directly in the main stage!
  if (pluginSlot && bridge) {
    const slotContext: Record<string, unknown> =
      spec.kind === 'agy'
        ? { initialSurface: stageSubTab || 'runtime', tab: stageSubTab || 'runtime' }
        : spec.kind === 'codex'
          ? { tab: stageSubTab || 'overview', initialTab: stageSubTab || 'overview' }
          : {};
    return (
      <section
        className="v10-main-workbench is-plugin-host"
        data-testid={`v10-main-workbench-${spec.kind}`}
        aria-label={spec.studioTitle}
      >
        <MountedPage
          key={`${pluginSlot.registrationKey}:${stageSubTab}`}
          page={pluginSlot}
          bridge={bridge}
          app={app}
          context={slotContext}
        />
      </section>
    );
  }

  const root = sessionUrl(session.id);
  const gitState = useInspection<{ git: GitStatusSummary }>(
    app,
    session.id ? `${root}/git` : undefined,
    (session.lastSeq ?? 0) + refreshTick,
  );
  const rulesState = useInspection<{ instructions: InstructionItem[] }>(
    app,
    session.id ? `${root}/rules` : undefined,
    refreshTick,
  );

  const profile = getCliEngineProfile(harness ?? { kind: session.harnessKind, id: session.harnessId });
  const activeTabDef = spec.stageTabs.find((t) => t.id === stageSubTab) ?? spec.stageTabs[0];
  const activeSection = activeTabDef?.section ?? 'overview';

  const stats = useMemo(() => {
    const toolCounts = new Map<string, number>();
    const recentSteps: Array<{ id: string; title: string; icon: string; state: string; path?: string }> = [];
    const touchedFiles = new Set<string>();
    for (const run of runs) {
      for (const st of run.steps) {
        const k = st.icon || 'tool';
        toolCounts.set(k, (toolCounts.get(k) ?? 0) + 1);
        if (st.path) touchedFiles.add(st.path);
        recentSteps.push({ id: st.id, title: st.title, icon: st.icon, state: st.state, path: st.path });
      }
    }
    const assistantReplies = rows.filter((r): r is Message => r.kind === 'assistant' && !r.interim).length;
    const userTurns = rows.filter((r): r is Message => r.kind === 'user').length;
    return {
      toolCounts: [...toolCounts.entries()].sort((a, b) => b[1] - a[1]),
      totalSteps: recentSteps.length,
      recentSteps: recentSteps.slice(-10).reverse(),
      touchedFiles: [...touchedFiles].slice(-12).reverse(),
      assistantReplies,
      userTurns,
    };
  }, [rows, runs]);

  const git = gitState.data?.git;
  const gitFiles = useMemo(() => {
    if (!git || !Array.isArray(git.changes)) return [];
    const statusLabel: Record<string, string> = {
      added: '新增',
      modified: '已修改',
      deleted: '已删除',
      renamed: '重命名',
      untracked: '未跟踪',
      conflicted: '冲突',
    };
    return git.changes.slice(0, 30).map((c) => ({
      path: c.path,
      badge: c.staged ? `暂存 · ${statusLabel[c.status] ?? c.status}` : (statusLabel[c.status] ?? c.status),
      staged: c.staged,
      isUntracked: c.status === 'untracked',
    }));
  }, [git]);

  const instructions = rulesState.data?.instructions ?? [];
  const ledgerSteps = ledger?.steps ?? [];
  const doneSteps = ledgerSteps.filter((st) => st.status === 'done').length;
  const nextPendingStep = ledgerSteps.find((st) => st.status !== 'done');
  const readyOtherEngines = app.harnesses.filter((h) => h.health === 'ready' && h.id !== session.harnessId).slice(0, 6);
  const modelLabel = formatCliModelFallbackLabel(session.actualModel || session.model || harness?.defaultModelId);

  const showSection = (sec: 'overview' | 'diff' | 'rules' | 'activity') =>
    activeSection === 'overview' || activeSection === sec;

  return (
    <section
      className="v10-main-workbench"
      data-testid={`v10-main-workbench-${spec.kind}`}
      data-engine-kind={spec.kind}
      aria-label={spec.studioTitle}
    >
      <div className="v10-mw-inner">
        {/* Studio Hero Banner */}
        <header className="v10-mw-hero">
          <div className="v10-mw-hero-left">
            <span className="v10-mw-logo">
              <EngineLogo kind={harness?.kind ?? session.harnessKind} id={harness?.id ?? session.harnessId} size={22} />
            </span>
            <div className="v10-mw-hero-copy">
              <div className="v10-mw-title-row">
                <h2>{spec.studioTitle}</h2>
                <span className="v10-mw-pill is-accent">{modelLabel}</span>
                {harness?.version && <span className="v10-mw-pill">v{harness.version}</span>}
                <span className="v10-mw-pill">{profile?.protocolSummary ?? harness?.protocolLabel ?? spec.kind}</span>
              </div>
              <p>{spec.tagline}</p>
            </div>
          </div>
          <div className="v10-mw-hero-actions">
            <button type="button" className="btn subtle" onClick={() => setRefreshTick((t) => t + 1)}>
              <Icon name="refresh" size={13} />刷新
            </button>
            <button type="button" className="btn subtle" onClick={() => app.openDialog('engine')}>
              <Icon name="switch" size={13} />切换引擎
            </button>
            <button type="button" className="btn subtle" onClick={() => app.go('engine-detail', session.harnessId)}>
              <Icon name="settings" size={13} />引擎配置
            </button>
            <button type="button" className="btn primary" onClick={onBackToChat}>
              返回对话流
            </button>
          </div>
        </header>

        {/* Live Telemetry Strip */}
        <div className="v10-mw-kpis">
          <div className="v10-mw-kpi">
            <small>对话轮次</small>
            <strong>{stats.userTurns} 问 · {stats.assistantReplies} 答</strong>
          </div>
          <div className="v10-mw-kpi">
            <small>已执行工具步</small>
            <strong>{stats.totalSteps} 步</strong>
          </div>
          <div className="v10-mw-kpi">
            <small>工作区改动</small>
            <strong>{git ? `${gitFiles.length} 个文件${git.branch ? ` · ${git.branch}` : ''}` : '读取中…'}</strong>
          </div>
          <div className="v10-mw-kpi">
            <small>规则 / 技能</small>
            <strong>{instructions.length} 项 · {spec.contextFileHint}</strong>
          </div>
        </div>

        {/* Dedicated Engine Workflows */}
        {showSection('overview') && (
          <section className="v10-mw-section" aria-label="引擎专属工作流">
            <div className="v10-mw-sec-head">
              <strong>{spec.kind === 'kiro' ? 'Kiro Spec 规范驱动流水线' : '原生专属工作流'}</strong>
              <small>点击卡片立即填入指令并切回输入框执行</small>
            </div>
            <div className="v10-mw-wf-grid">
              {spec.workflows.map((wf) => (
                <button
                  key={wf.id}
                  type="button"
                  disabled={readOnly}
                  className="v10-mw-wf-card"
                  onClick={() => {
                    onFillPrompt(wf.prompt);
                    onBackToChat();
                  }}
                >
                  <div className="v10-mw-wf-head">
                    <strong>{wf.title}</strong>
                    <span className="v10-mw-pill is-accent">{wf.badge}</span>
                  </div>
                  <p>{wf.desc}</p>
                </button>
              ))}
            </div>
          </section>
        )}

        {/* Main 2-Column Live Panels */}
        <div className={'v10-mw-grid' + (activeSection !== 'overview' ? ' is-single' : '')}>
          {/* Task Ledger / Plan Progress */}
          {showSection('overview') && (
            <section className="v10-mw-card">
              <div className="v10-mw-sec-head">
                <strong>任务账本与计划进度</strong>
                <small>{ledgerSteps.length ? `${doneSteps}/${ledgerSteps.length} 已完成` : '尚未创建步骤'}</small>
              </div>
              {ledger?.objective && <p className="v10-mw-note">{ledger.objective}</p>}
              {ledgerSteps.length > 0 ? (
                <>
                  <div className="v10-mw-progress">
                    <i style={{ width: `${Math.round((doneSteps / ledgerSteps.length) * 100)}%` }} />
                  </div>
                  <ul className="v10-mw-list">
                    {ledgerSteps.slice(0, 8).map((st) => (
                      <li key={st.id} data-status={st.status}>
                        <span className="v10-mw-dot" />
                        <span className="fit">{st.title}</span>
                        <small>{st.status === 'done' ? '完成' : st.status === 'in_progress' ? '进行中' : '待办'}</small>
                      </li>
                    ))}
                  </ul>
                  {nextPendingStep && !readOnly && (
                    <button
                      type="button"
                      className="btn subtle"
                      onClick={() => {
                        onFillPrompt(`继续推进下一步任务：${nextPendingStep.title}`);
                        onBackToChat();
                      }}
                    >
                      继续推进「{nextPendingStep.title.slice(0, 28)}」
                    </button>
                  )}
                </>
              ) : (
                <p className="v10-mw-empty">
                  当前会话还没有结构化任务步骤。可点击上方 <code>/plan</code> 或 <code>/goal</code> 让 {harness?.displayName ?? spec.studioTitle} 自动建立计划。
                </p>
              )}
            </section>
          )}

          {/* Reasoning & Tool Activity */}
          {showSection('activity') && (
            <section className="v10-mw-card">
              <div className="v10-mw-sec-head">
                <strong>{spec.kind === 'deepseekharness' || spec.kind === 'kimicode' ? '深度思维链与工具轨迹' : '工具调用与执行轨迹'}</strong>
                <small>{stats.totalSteps} 项记录</small>
              </div>
              {liveActivity.thinkingText && (
                <div className="v10-mw-cot">
                  <small>最新推理思考摘要</small>
                  <pre>{liveActivity.thinkingText.slice(-600)}</pre>
                </div>
              )}
              {stats.toolCounts.length > 0 && (
                <div className="v10-mw-chips">
                  {stats.toolCounts.map(([k, n]) => (
                    <span key={k} className="v10-mw-pill">
                      {k} × {n}
                    </span>
                  ))}
                </div>
              )}
              {stats.recentSteps.length > 0 ? (
                <div className="v10-mw-rows">
                  {stats.recentSteps.map((st) => (
                    <button
                      key={st.id}
                      type="button"
                      className="v10-mw-row"
                      onClick={() => {
                        onBackToChat();
                        onJumpStep(st.id);
                      }}
                    >
                      <Icon name={st.icon || 'terminal'} size={13} />
                      <span className="fit">{st.title}</span>
                      <small>{st.state === 'ok' ? '完成' : st.state === 'running' ? '运行中' : st.state}</small>
                    </button>
                  ))}
                </div>
              ) : (
                <p className="v10-mw-empty">尚无工具执行记录，发送任务后这里会实时呈现每一步调用与输出。</p>
              )}
            </section>
          )}

          {/* Live Workspace Git Changes */}
          {showSection('diff') && (
            <section className="v10-mw-card">
              <div className="v10-mw-sec-head">
                <strong>工作区代码改动 (Git)</strong>
                <button type="button" className="text-btn" onClick={() => onOpenInspector({ tab: 'git' })}>
                  完整审查面板
                </button>
              </div>
              {gitFiles.length > 0 ? (
                <div className="v10-mw-rows">
                  {gitFiles.map((item) => (
                    <button
                      key={`${item.badge}:${item.path}`}
                      type="button"
                      className="v10-mw-row"
                      onClick={() => onOpenFile(item.path, !item.isUntracked, item.staged)}
                    >
                      <Icon name="git" size={13} />
                      <span className="fit">{item.path}</span>
                      <small>{item.badge}</small>
                    </button>
                  ))}
                </div>
              ) : (
                <p className="v10-mw-empty">{gitState.error || '当前工作区暂无未提交代码改动。'}</p>
              )}
            </section>
          )}

          {/* Rules, Context & Skills */}
          {showSection('rules') && (
            <section className="v10-mw-card">
              <div className="v10-mw-sec-head">
                <strong>项目规则、记忆与技能</strong>
                <small>{spec.contextFileHint}</small>
              </div>
              {instructions.length > 0 ? (
                <div className="v10-mw-rows">
                  {instructions.slice(0, 16).map((item) => (
                    <button
                      key={item.relativePath}
                      type="button"
                      className="v10-mw-row"
                      onClick={() => onOpenFile(item.relativePath, false)}
                    >
                      <Icon name={item.kind === 'skill' ? 'spark' : 'paper'} size={13} />
                      <span className="fit">{item.relativePath}</span>
                      <small>{item.kind === 'skill' ? '技能' : '规则'}</small>
                    </button>
                  ))}
                </div>
              ) : (
                <p className="v10-mw-empty">当前项目未扫描到规则或技能文件（可创建 {spec.contextFileHint}）。</p>
              )}

              {readyOtherEngines.length > 0 && (
                <div className="v10-mw-relay">
                  <small>无缝切换其他已就绪 CLI 引擎（保留本会话上下文与任务账本）：</small>
                  <div className="v10-mw-chips">
                    {readyOtherEngines.map((h) => (
                      <button
                        key={h.id}
                        type="button"
                        className="v10-mw-relay-btn"
                        onClick={() => app.openDialog('engine')}
                      >
                        <EngineLogo kind={h.kind} id={h.id} size={12} />
                        <span>{h.displayName}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </section>
          )}
        </div>
      </div>
    </section>
  );
}
