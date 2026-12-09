import type { HarnessInfo } from '@harnessmate/protocol';
import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModalHost } from '../src/components/Modals';
import { MissionControlView } from '../src/components/spatial/MissionControlView';
import { canStartHarness, describeHarnessAvailability } from '../src/lib/harness-availability';
import { useAppStore } from '../src/stores/app-store';

vi.mock('../src/stores/app-store', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/stores/app-store')>();
  const bound = original.useAppStore;
  return {
    ...original,
    useAppStore: Object.assign(
      (selector?: (state: ReturnType<typeof bound.getState>) => unknown) =>
        selector ? selector(bound.getState()) : bound.getState(),
      bound,
    ),
  };
});

function makeHarness(id: string, health: HarnessInfo['health'], binaryPath: string | null): HarnessInfo {
  return {
    id,
    kind: 'codex',
    displayName: id,
    description: id,
    protocolLabel: 'Test CLI',
    binaryPath,
    version: binaryPath ? '1.0.0' : null,
    health,
    models: [],
    capabilities: {
      streaming: true, interactiveApproval: false, reasoningEfforts: [], permissionModes: ['accept_edits'],
      sessionResume: false, sessionFork: false, imageInput: false, subagents: false,
    },
  };
}
const missing = makeHarness('Missing CLI', 'unavailable', null);
const signedOut = makeHarness('Signed Out', 'unauthenticated', '/test/bin/signed-out');
const broken = makeHarness('Broken CLI', 'degraded', '/test/bin/broken');
const ready = makeHarness('Ready CLI', 'ready', '/test/bin/ready');

function descendants(node: ReactNode): ReactElement<Record<string, any>>[] {
  return Children.toArray(node).flatMap((child) =>
    isValidElement<Record<string, any>>(child) ? [child, ...descendants(child.props.children)] : [],
  );
}

describe('CLI availability', () => {
  afterEach(() => {
    useAppStore.setState({ activeModal: null, harnesses: [], newSessionPresetHarnessId: null });
    vi.unstubAllGlobals();
  });

  it('keeps binary detection, login required, probe failure and ready separate', () => {
    expect([missing, signedOut, broken, ready].map((h) => describeHarnessAvailability(h).label))
      .toEqual(['未检测到', '需要登录', '探测异常', '就绪']);
    expect([missing, signedOut, broken, ready].map(canStartHarness)).toEqual([false, false, false, true]);
  });

  it('opens configuration, not a new session, for an unavailable mission control card', () => {
    const onNewSession = vi.fn();
    const onOpenHarnessSettings = vi.fn();
    const panel = MissionControlView({
      sessions: [], workspaces: [], harnesses: [missing, ready, signedOut],
      onNewSession, onOpenHarnessSettings, onSelectSession: vi.fn(), onForkSession: vi.fn(), onOpenWorkbench: vi.fn(),
    });
    const buttons = descendants(panel).filter((node) => node.type === 'button');
    for (const harness of [missing, signedOut]) {
      const button = buttons.find((node) => node.props['aria-label']?.startsWith(harness.displayName + '：'));
      expect(button?.props['aria-label']).toContain('打开 CLI 引擎设置');
      button?.props.onClick();
    }
    expect(onOpenHarnessSettings).toHaveBeenCalledTimes(2);
    expect(onNewSession).not.toHaveBeenCalled();
    const launch = buttons.find((node) => node.props['aria-label'] === '启动 Ready CLI');
    expect(launch).toBeTruthy();
    launch?.props.onClick();
    expect(onNewSession).toHaveBeenCalledExactlyOnceWith(ready.id);
  });

  it('disables new-session submission with no ready engine or an unavailable explicit preset', () => {
    vi.stubGlobal('window', {});
    useAppStore.setState({ activeModal: 'new_session', harnesses: [missing, signedOut], newSessionPresetHarnessId: null });
    const html = renderToStaticMarkup(<ModalHost />);
    expect(html).toContain('暂时没有就绪的引擎');
    expect(html).toContain('导入本机会话');
    expect(html).not.toContain('仅创建本地草稿');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>创建并进入对话<\/button>/);
    expect(html).not.toContain('未安装');

    useAppStore.setState({ harnesses: [missing, ready], newSessionPresetHarnessId: missing.id });
    const presetHtml = renderToStaticMarkup(<ModalHost />);
    expect(presetHtml).toContain('Missing CLI 未检测到');
    expect(presetHtml).toMatch(/<button[^>]*>仅创建本地草稿<\/button>/);
    expect(presetHtml).toContain('不会启动 CLI 或创建工作树');
    expect(presetHtml).toMatch(/<button[^>]*disabled=""[^>]*>创建并进入对话<\/button>/);
  });
});
