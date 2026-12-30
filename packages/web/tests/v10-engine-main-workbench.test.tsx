import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { HarnessInfo, Session, Workspace } from '@harnessmate/protocol';
import {
  EngineModeBar,
  MainEngineWorkbench,
  resolveEngineWorkbenchSpec,
} from '../src/plugins/v10-html-native/EngineWorkbench';
import type { DeskApp } from '../src/plugins/v10-html-native/desk-types';

const workspace = { id: 'ws-1', name: 'Demo', rootPath: 'D:/Demo', gitBranch: 'main' } as Workspace;

function makeSession(kind: Session['harnessKind'], id: string): Session {
  return {
    id: `sess-${id}`,
    workspaceId: 'ws-1',
    title: `Session ${id}`,
    harnessId: id,
    harnessKind: kind,
    model: 'default-model',
    actualModel: 'default-model',
    cwd: 'D:/Demo',
    status: 'idle',
    permissionMode: 'manual',
    pendingApprovalCount: 0,
    lastSeq: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  } as unknown as Session;
}

function makeApp(session: Session, harnesses: HarnessInfo[]): DeskApp {
  return {
    route: { page: 'session', id: session.id },
    workspace,
    workspaces: [workspace],
    session,
    sessions: [session],
    harnesses,
    plugins: [],
    events: [],
    eventsLoading: false,
    eventsMore: false,
    connected: false,
    tone: 'light',
    reducedMotion: false,
    pinned: new Set<string>(),
    draft: '',
    draftAttachments: [],
    verifiedContext: null,
    go: vi.fn(),
    openDialog: vi.fn(),
    setDraft: vi.fn(),
    appendDraft: vi.fn(),
    api: { get: vi.fn(), request: vi.fn(), invoke: vi.fn() },
  } as unknown as DeskApp;
}

describe('Main-stage CLI engine auto-adaptation workbenches', () => {
  const engines: Array<[Session['harnessKind'], string, string, string]> = [
    ['claude', 'claude', 'Claude Code 工作台', 'CLAUDE.md'],
    ['deepseekharness', 'deepseekharness', 'DeepSeek 推理工作台', '深度思维链'],
    ['hm', 'hm', 'HarnessMate 本地工作台', 'OpenAI 兼容端点'],
    ['gemini', 'gemini', 'Gemini CLI 工作台', 'GEMINI.md'],
    ['qwen', 'qwen', 'Qwen Code 工作台', 'Qwen3-Coder'],
    ['opencode', 'opencode', 'OpenCode 工作台', 'Build / Plan'],
    ['copilot', 'copilot', 'GitHub Copilot 工作台', 'PR 级变更审阅'],
    ['kimicode', 'kimicode', 'Kimi Code 工作台', '长上下文'],
    ['codebuddy', 'codebuddy', 'CodeBuddy 工作台', 'acceptEdits'],
    ['goose', 'goose', 'Goose 工作台', 'Recipe'],
    ['kiro', 'kiro', 'Kiro Spec 工作台', 'Requirements 需求规格'],
    ['zcode', 'zcode', 'ZCode 工作台', 'ACP / App-Server'],
    ['agy', 'agy', 'Antigravity 工作台', 'Swarm 蜂群'],
    ['codex', 'codex', 'Codex 桌面工作台', '计划 / 目标'],
  ];

  it('resolves dedicated studio specs and renders full main-stage workbenches for every CLI engine', () => {
    for (const [kind, id, expectedTitle, expectedFeature] of engines) {
      const session = makeSession(kind, id);
      const harness = { id, kind, driverId: id, displayName: expectedTitle, health: 'ready', models: [] } as unknown as HarnessInfo;
      const spec = resolveEngineWorkbenchSpec(session, harness);
      expect(spec.studioTitle).toBe(expectedTitle);

      const barHtml = renderToStaticMarkup(
        <EngineModeBar
          spec={spec}
          harness={harness}
          session={session}
          stageMode="workbench"
          stageSubTab={spec.stageTabs[0]!.id}
          readOnly={false}
          onSelectChat={() => {}}
          onSelectStageTab={() => {}}
          onQuickSlash={() => {}}
          onSwitchEngine={() => {}}
        />,
      );
      expect(barHtml).toContain(`data-engine-kind="${spec.kind}"`);
      expect(barHtml).toContain(expectedTitle);
      expect(barHtml).toContain('对话流');

      const wbHtml = renderToStaticMarkup(
        <MainEngineWorkbench
          app={makeApp(session, [harness])}
          session={session}
          harness={harness}
          spec={spec}
          stageSubTab={spec.stageTabs[0]!.id}
          rows={[]}
          runs={[]}
          liveActivity={{ phase: 'idle', thinkingText: '', activeTools: [] }}
          readOnly={false}
          onBackToChat={() => {}}
          onFillPrompt={() => {}}
          onOpenFile={() => {}}
          onJumpStep={() => {}}
          onOpenInspector={() => {}}
        />,
      );
      expect(wbHtml).toContain(`data-testid="v10-main-workbench-${spec.kind}"`);
      expect(wbHtml).toContain(expectedTitle);
      expect(barHtml + wbHtml).toContain(expectedFeature);
    }
  });
});
