import type { Session, Workspace } from '@harnessmate/protocol';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BLUE_DESK_APPEARANCE, BLUE_FOLD_APPEARANCE, blueFoldSurfaceProps,
  readShellAppearance, writeShellAppearance,
} from '../src/lib/blue-fold-appearance';
import { BlueDeskCue, BlueDeskMasthead, BlueDeskTime } from '../src/plugins/chat-default/BlueDeskRoom';
import { BlueDeskApprovals, BlueDeskHeader, BlueDeskProjectOverview, BlueDeskRail } from '../src/plugins/shell-default/BlueDeskShell';

const empty = () => {};
const workspace = { id: 'a', name: '实际维护项目', rootPath: '/local/fixture/alpha' } as Workspace;
const session = {
  id: 'work-session-a', workspaceId: workspace.id, title: '实际会话', harnessId: 'codex', harnessKind: 'codex',
  status: 'awaiting_approval', pendingApprovalCount: 2, actualModel: 'confirmed-native-model', worktreeBranch: 'fix/thread',
  updatedAt: 1_767_000_000_000,
} as Session;

afterEach(() => vi.unstubAllGlobals());

describe('full V10 independent layout', () => {
  it('keeps the original default and old shallow-blue preference independent from full V10', () => {
    const local = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => local.get(key) ?? null,
      setItem: (key: string, value: string) => local.set(key, value),
      removeItem: (key: string) => local.delete(key),
    });
    expect(readShellAppearance()).toBeUndefined();
    writeShellAppearance(BLUE_FOLD_APPEARANCE);
    expect(readShellAppearance()).toBe(BLUE_FOLD_APPEARANCE);
    writeShellAppearance(BLUE_DESK_APPEARANCE);
    expect(readShellAppearance()).toBe(BLUE_DESK_APPEARANCE);
    expect(blueFoldSurfaceProps(BLUE_DESK_APPEARANCE)).toEqual({ hmChatAppearance: BLUE_DESK_APPEARANCE });
    writeShellAppearance(undefined);
    expect(readShellAppearance()).toBeUndefined();
  });

  it('renders independent compact chrome and project tree with current session and real waiting state', () => {
    const header = renderToStaticMarkup(<BlueDeskHeader connected railOpen hasPrevious={false} pending={2}
      appearance={BLUE_DESK_APPEARANCE} onAppearance={empty} onToggleRail={empty}
      onBack={empty} onHome={empty} onOpenApprovals={empty} />);
    const rail = renderToStaticMarkup(<BlueDeskRail workspaces={[workspace]} sessions={[session]} harnesses={[]}
      pinned={new Set()} selectedId={session.id} currentSection="chat" open isDrawer={false}
      onClose={empty} onAction={empty} onSession={empty} onNewIn={empty} />);
    expect(header).toContain('blue-desk-header');
    expect(header).toContain('2 项待处理');
    expect(header).not.toContain('模拟在线');
    expect(header).not.toContain('hm-top-deck');
    expect(rail).toContain('blue-desk-project-tree');
    expect(rail).toContain('实际维护项目');
    expect(rail).toContain('实际会话');
    expect(rail).toContain('aria-current="true"');
    expect(rail).not.toContain('hm-sidebar-tool-grid');
  });

  it('shows actual workspace, branch, reported model, and existing task/permission facts in the new room', () => {
    const root = renderToStaticMarkup(<>
      <BlueDeskMasthead session={session} workspace={workspace.name} heading={<button>{session.title}</button>}
        actions={<button>检视</button>} connected />
      <BlueDeskCue session={session} connected syncing={false} showRequests requestsOpen={false}
        onRequests={empty} onFiles={empty} tasks={{ done: 1, total: 3 }} onLedger={empty} />
      <BlueDeskTime at={session.updatedAt} />
    </>);
    expect(root).toContain('blue-desk-masthead');
    expect(root).toContain('实际维护项目');
    expect(root).toContain('fix/thread');
    expect(root).toContain('confirmed-native-model');
    expect(root).toContain('2 项需人工确认');
    expect(root).toContain('1/3');
    expect(root).toContain(new Date(session.updatedAt).toISOString());
    expect(renderToStaticMarkup(<BlueDeskTime at={0} />)).toBe('');
  });

  it('uses the live workspace list and only includes sessions waiting for approval in the inbox', () => {
    const other = { ...session, id: 'b', title: '普通会话', status: 'idle', pendingApprovalCount: 0 } as Session;
    const approval = renderToStaticMarkup(<BlueDeskApprovals sessions={[session, other]} onSelect={empty} />);
    const overview = renderToStaticMarkup(<BlueDeskProjectOverview workspaces={[workspace]} sessions={[session, other]}
      onAdd={empty} onNew={empty} onSession={empty} />);
    expect(approval).toContain('实际会话');
    expect(approval).not.toContain('普通会话');
    expect(overview).toContain('实际会话');
    expect(overview).toContain('普通会话');
    expect(overview).toContain(workspace.rootPath);
  });
});
