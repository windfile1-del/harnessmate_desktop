import type { RemoteAccessStatusDto } from '@harnessmate/plugin-api';
import type { CheckpointRevertResult } from '@harnessmate/protocol';
import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RevertCheckpointDialog, undoCheckpointRevert } from '../src/components/CheckpointControls';
import { CustomHarnessArguments } from '../src/plugins/management/HarnessSettings';
import { getRemoteHttpsUrl, watchActivePairing, withoutExpiredPairing } from '../src/plugins/remote-mobile/pairing-status';

describe('checkpoint confirmation and undo', () => {
  it('unmounts the confirmation form on close and requires a new confirmation', () => {
    const props = {
      turnSeq: 1, harnessLabel: 'Codex', supportsNativeRollback: true, checkpointId: 'checkpoint',
      onCancel: vi.fn(), onConfirm: vi.fn(),
    };
    expect(RevertCheckpointDialog({ ...props, open: false })).toBeNull();
    expect(RevertCheckpointDialog({ ...props, open: true })?.key).toBe('checkpoint');
    expect(RevertCheckpointDialog({ ...props, open: true, checkpointId: 'other' })?.key).toBe('other');
    const reopened = renderToStaticMarkup(<RevertCheckpointDialog {...props} open />);
    expect(reopened).toMatch(/<input[^>]*type="checkbox"[^>]*\/>/);
    expect(reopened).not.toMatch(/<input(?=[^>]*type="checkbox")(?=[^>]*checked="")/);
    expect(reopened).toMatch(/<button[^>]*disabled=""[^>]*>(?:(?!<\/button>).)*执行回滚/);
  });

  it('keeps the exact protective checkpoint for a retry after failed undo', async () => {
    const previous: CheckpointRevertResult = {
      revertedToCheckpointId: 'old', targetTurnSeq: 4, preRevertCheckpointId: 'protective',
      modeUsed: 'files_only', nativeRolledBack: false, newNativeBindingReset: false,
      filesRestored: 1, untrackedRemoved: 0, skippedLargeFiles: [],
    };
    const revert = vi.fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ...previous, revertedToCheckpointId: 'protective' });
    const clear = vi.fn();

    await undoCheckpointRevert('session', previous, revert, clear);
    expect(clear).not.toHaveBeenCalled();
    await undoCheckpointRevert('session', previous, revert, clear);
    expect(revert.mock.calls).toEqual([
      ['session', { checkpointId: 'protective', mode: 'files_only' }],
      ['session', { checkpointId: 'protective', mode: 'files_only' }],
    ]);
    expect(clear).toHaveBeenCalledExactlyOnceWith('session');
  });
});

function descendants(node: ReactNode): ReactElement<Record<string, any>>[] {
  return Children.toArray(node).flatMap((child) =>
    isValidElement<Record<string, any>>(child) ? [child, ...descendants(child.props.children)] : [],
  );
}

it('edits an ACP argument as one literal value, including spaces, quotes, and backslashes', () => {
  const changed = vi.fn();
  const args = ['acp', '--config', '', '--name', ''];
  const elements = descendants(CustomHarnessArguments({ args, onChange: changed }));
  const inputs = elements.filter((element) => element.type === 'input');
  expect(inputs).toHaveLength(5);
  expect(inputs[2]?.props['aria-label']).toBe('ACP 参数 3');

  const path = 'D:\\My Tools\\profiles\\ACP profile.json';
  inputs[2]?.props.onChange({ currentTarget: { value: path } });
  expect(changed).toHaveBeenLastCalledWith(['acp', '--config', path, '--name', '']);

  inputs[4]?.props.onChange({ currentTarget: { value: 'Agent "Local"' } });
  expect(changed).toHaveBeenLastCalledWith(['acp', '--config', '', '--name', 'Agent "Local"']);
  elements.find((element) => element.props['aria-label'] === '移除 ACP 参数 5')?.props.onClick();
  expect(changed).toHaveBeenLastCalledWith(['acp', '--config', '', '--name']);
});

describe('mobile pairing status freshness', () => {
  afterEach(() => { vi.useRealTimers(); });

  const expiresAt = 10_000;
  const status: RemoteAccessStatusDto = {
    protocolVersion: '1',
    desktopId: 'desktop',
    desktopName: 'test',
    port: 4789,
    lanEnabled: true,
    lanAddresses: [],
    tailscaleAddresses: [],
    activePairing: { code: '123456', expiresAt, qrUri: '' },
    pairedDevices: [],
  };

  it('polls for a code consumed by the mobile client, then stops when the code disappears', () => {
    vi.useFakeTimers();
    vi.setSystemTime(5_000);
    const expire = vi.fn();
    const refresh = vi.fn(() => stop()); // The updated status has no active pairing; the effect cleans up.
    const stop = watchActivePairing(expiresAt, refresh, expire);

    vi.advanceTimersByTime(2_000);
    expect(refresh).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5_000);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(expire).not.toHaveBeenCalled();
  });

  it('hides the code at its deadline even without a response, including a stale late result', () => {
    vi.useFakeTimers();
    vi.setSystemTime(5_000);
    let visible: RemoteAccessStatusDto = status;
    const refresh = vi.fn();
    const expire = vi.fn(() => { visible = withoutExpiredPairing(visible); });
    const stop = watchActivePairing(expiresAt, refresh, expire);

    vi.advanceTimersByTime(4_999);
    expect(visible.activePairing?.code).toBe('123456');
    vi.advanceTimersByTime(1);
    expect(visible.activePairing).toBeNull();
    expect(withoutExpiredPairing(status).activePairing).toBeNull();
    expect(expire).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5_000);
    expect(refresh).toHaveBeenCalledTimes(2);
    stop();
  });

  it('only advertises configured HTTPS addresses, not old HTTP endpoints', () => {
    expect(getRemoteHttpsUrl('https://desktop.example:443')).toBe('https://desktop.example:443');
    expect(getRemoteHttpsUrl('http://desktop.example:4789')).toBeNull();
    expect(getRemoteHttpsUrl(undefined)).toBeNull();
  });
});
