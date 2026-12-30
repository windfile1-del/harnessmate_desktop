import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Session, Workspace } from '@harnessmate/protocol';
import { buildSessionTree, isSubagentChildSession } from '../src/plugins/v10-html-native/session-tree';
import { EditDirectoriesPanel } from '../src/plugins/v10-html-native/EditDirectories';
import { WorkPage } from '../src/plugins/v10-html-native/WorkPages';
import type { DeskApp } from '../src/plugins/v10-html-native/desk-types';

function makeSession(overrides: Partial<Session> & Pick<Session, 'id' | 'title'>): Session {
  return {
    workspaceId: 'w1',
    harnessId: 'codex',
    harnessKind: 'codex',
    nativeSessionId: null,
    parentSessionId: null,
    forkMode: null,
    cwd: 'D:\\Project',
    worktreeBranch: null,
    status: 'idle',
    model: null,
    reasoningEffort: null,
    permissionMode: 'auto',
    lastSeq: 0,
    pendingApprovalCount: 0,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  } as Session;
}

function makeApp(sessions: Session[], route: DeskApp['route']): DeskApp {
  const workspace: Workspace = {
    id: 'w1',
    name: 'Project',
    rootPath: 'D:\\Project',
    isGitRepo: false,
    gitBranch: null,
    createdAt: 1,
  };
  return {
    api: {
      get: async () => ({ events: [] }) as never,
      request: async () => ({}) as never,
      invoke: async () => ({}) as never,
    },
    route,
    dialog: null,
    session: sessions[0] ?? null,
    workspace,
    workspaces: [workspace],
    sessions,
    harnesses: [],
    plugins: [],
    events: [],
    eventsLoading: false,
    eventsMore: false,
    connected: true,
    tone: 'light',
    reducedMotion: true,
    pinned: new Set(),
    draft: '',
    draftAttachments: [],
    verifiedContext: null,
    go: () => {},
    setTone: () => {},
    setReducedMotion: () => {},
    openDialog: () => {},
    closeDialog: () => {},
    chooseWorkspace: () => {},
    openSession: () => {},
    refresh: async () => {},
    loadMoreEvents: async () => {},
    notify: () => {},
    confirm: async () => true,
    setDraft: () => {},
    appendDraft: () => {},
    attachFiles: async () => {},
    attachReference: async () => {},
    detachFile: () => {},
    sendDraft: async () => {},
    interrupt: async () => {},
    togglePin: async () => {},
    archiveSession: async () => true,
    deleteSession: async () => true,
  };
}

describe('V10 subagent tree grouping', () => {
  it('groups subagent children under parent, leaves forks flat, tracks descendant states, and guards cycles', () => {
    const parent = makeSession({ id: 'p', title: 'Main Session' });
    const childRunning = makeSession({ id: 'c1', title: '[子任务] Research', parentSessionId: 'p', status: 'running' });
    const grandChildApproval = makeSession({
      id: 'c1-a',
      title: '[子任务] Verify',
      parentSessionId: 'c1',
      status: 'awaiting_approval',
      pendingApprovalCount: 1,
    });
    const userFork = makeSession({ id: 'f1', title: 'Forked Branch', parentSessionId: 'p', forkMode: 'native' });
    const orphan = makeSession({ id: 'o1', title: '[子任务] Orphan', parentSessionId: 'missing-parent' });
    const cycleA = makeSession({ id: 'cyA', title: 'Cycle A', parentSessionId: 'cyB' });
    const cycleB = makeSession({ id: 'cyB', title: 'Cycle B', parentSessionId: 'cyA' });

    expect(isSubagentChildSession(childRunning)).toBe(true);
    expect(isSubagentChildSession(userFork)).toBe(false);
    expect(isSubagentChildSession(parent)).toBe(false);

    const tree = buildSessionTree([parent, childRunning, grandChildApproval, userFork, orphan, cycleA, cycleB]);
    const rootIds = tree.map((n) => n.session.id);
    expect(rootIds).toContain('p');
    expect(rootIds).toContain('f1');
    expect(rootIds).toContain('o1');
    // Both cyclic nodes are still reachable without infinite recursion.
    expect(rootIds.some((id) => id === 'cyA' || id === 'cyB')).toBe(true);

    const pNode = tree.find((n) => n.session.id === 'p')!;
    expect(pNode.children.map((c) => c.session.id)).toEqual(['c1']);
    expect(pNode.children[0]!.depth).toBe(1);
    expect(pNode.children[0]!.children.map((g) => g.session.id)).toEqual(['c1-a']);
    expect(pNode.children[0]!.children[0]!.depth).toBe(2);
    expect(pNode.totalDescendants).toBe(2);
    expect(pNode.hasRunningDescendant).toBe(true);
    expect(pNode.hasApprovalDescendant).toBe(true);

    const flat = buildSessionTree([parent, childRunning], { flatten: true });
    expect(flat).toHaveLength(2);
    expect(flat.every((n) => n.children.length === 0 && n.depth === 0)).toBe(true);
  });
});

describe('V10 trusted directories & archive delete controls', () => {
  it('renders primary workspace and multi-directory equal-trust guidance', () => {
    const s = makeSession({ id: 's1', title: 'Main', cwd: 'D:\\MainWork' });
    const html = renderToStaticMarkup(
      <EditDirectoriesPanel app={makeApp([s], { page: 'work', id: 's1' })} id="s1" cwd={s.cwd} autoLoad={false} />,
    );
    expect(html).toContain('主工作区');
    expect(html).toContain('D:\\MainWork');
    expect(html).toContain('同等信任地位');
    expect(html).toContain('添加目录');
  });

  it('renders archive/restore and permanent delete actions in archive history and detail pages', () => {
    const archived = makeSession({ id: 'a1', title: 'Old Session', status: 'archived' });
    const active = makeSession({ id: 'a2', title: 'Active Session', status: 'idle' });
    const listHtml = renderToStaticMarkup(
      <WorkPage app={makeApp([archived, active], { page: 'history' })} />,
    );
    expect(listHtml).toContain('归档');
    expect(listHtml).toContain('删除');

    const detailHtml = renderToStaticMarkup(
      <WorkPage app={makeApp([archived], { page: 'archive-detail', id: 'a1' })} />,
    );
    expect(detailHtml).toContain('恢复到项目栏');
    expect(detailHtml).toContain('彻底删除');
  });
});
