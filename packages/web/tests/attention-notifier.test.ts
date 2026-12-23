import type { AttentionItem } from '@harnessmate/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  dispatchAttentionNotice,
  formatAttentionNotice,
  sendTestNotification,
} from '../src/plugins/v10-html-native/attention-notifier';
import { synthesizeNotificationWav } from '../src/plugins/v10-html-native/notification-sound';
import { defaultV10Preferences, readV10Preferences } from '../src/plugins/v10-html-native/tools-preferences';

function readAscii(bytes: Uint8Array, start: number, len: number): string {
  return String.fromCharCode(...bytes.subarray(start, start + len));
}

function analyzeWav(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const riff = readAscii(bytes, 0, 4);
  const wave = readAscii(bytes, 8, 4);
  const fmt = readAscii(bytes, 12, 4);
  const data = readAscii(bytes, 36, 4);
  const channels = view.getUint16(22, true);
  const sampleRate = view.getUint32(24, true);
  const bits = view.getUint16(34, true);
  const dataSize = view.getUint32(40, true);
  const count = dataSize / 2;
  let peak = 0;
  let rmsSum = 0;
  for (let i = 0; i < count; i += 1) {
    const s = view.getInt16(44 + i * 2, true) / 32767;
    peak = Math.max(peak, Math.abs(s));
    rmsSum += s * s;
  }
  return { riff, wave, fmt, data, channels, sampleRate, bits, dataSize, durationSec: count / sampleRate, peak, rms: Math.sqrt(rmsSum / count) };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('custom synthesized notification sounds', () => {
  it('generates distinct valid 44.1kHz 16-bit mono PCM WAV buffers for completed and approval', () => {
    const doneWav = synthesizeNotificationWav('completed');
    const approvalWav = synthesizeNotificationWav('approval');
    const doneInfo = analyzeWav(doneWav);
    const approvalInfo = analyzeWav(approvalWav);

    for (const info of [doneInfo, approvalInfo]) {
      expect(info.riff).toBe('RIFF');
      expect(info.wave).toBe('WAVE');
      expect(info.fmt).toBe('fmt ');
      expect(info.data).toBe('data');
      expect(info.channels).toBe(1);
      expect(info.sampleRate).toBe(44_100);
      expect(info.bits).toBe(16);
      expect(info.durationSec).toBeGreaterThan(0.7);
      expect(info.durationSec).toBeLessThan(1.5);
      expect(info.peak).toBeGreaterThan(0.5);
      expect(info.peak).toBeLessThanOrEqual(0.85);
      expect(info.rms).toBeGreaterThan(0.05);
    }
    expect(doneWav.byteLength).not.toBe(approvalWav.byteLength);
  });
});

describe('attention notifier formatting, silent Windows toast, and preferences', () => {
  it('formats only approval_needed and turn_completed attention items', () => {
    const approval: AttentionItem = {
      kind: 'approval_needed',
      sessionId: 's1',
      sessionTitle: '重构后端',
      harnessId: 'codex',
      approvalId: 'apr_1',
      summary: '执行 git push',
      timestamp: 1_000_000,
    };
    const done: AttentionItem = {
      kind: 'turn_completed',
      sessionId: 's1',
      sessionTitle: '重构后端',
      harnessId: 'gemini-agy',
      summary: 'Turn completed',
      timestamp: 1_004_000,
    };
    const noise: AttentionItem = {
      kind: 'session_updated',
      sessionId: 's1',
      sessionTitle: '重构后端',
      harnessId: 'codex',
      summary: 'Session updated',
      timestamp: 1_005_000,
    };

    expect(formatAttentionNotice(approval)).toMatchObject({
      sound: 'approval',
      title: 'HarnessMate · 需要审批',
      sessionId: 's1',
      approvalId: 'apr_1',
    });
    expect(formatAttentionNotice(done)).toMatchObject({
      sound: 'completed',
      title: 'HarnessMate · 任务已完成',
      sessionId: 's1',
    });
    expect(formatAttentionNotice(noise)).toBeNull();
  });

  it('passes silent: true to harnessMateBridge.notify, dedupes repeats, and honors background-only mode', () => {
    const notify = vi.fn();
    vi.stubGlobal('window', { harnessMateBridge: { notify } });
    vi.stubGlobal('document', { hidden: false, hasFocus: () => true });

    const notice = formatAttentionNotice({
      kind: 'approval_needed',
      sessionId: 's_dedupe',
      sessionTitle: '测试会话',
      harnessId: 'codex',
      approvalId: 'apr_dedupe',
      summary: '运行测试',
      timestamp: 2_000_000,
    })!;

    dispatchAttentionNotice(notice, { ...defaultV10Preferences, desktopNotifications: true, notificationSound: false, notifyOnlyWhenUnfocused: false });
    dispatchAttentionNotice(notice, { ...defaultV10Preferences, desktopNotifications: true, notificationSound: false, notifyOnlyWhenUnfocused: false });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(notice.title, notice.body, {
      silent: true,
      sessionId: 's_dedupe',
      approvalId: 'apr_dedupe',
    });

    const bgNotice = formatAttentionNotice({
      kind: 'turn_completed',
      sessionId: 's_bg',
      sessionTitle: '后台测试',
      harnessId: 'codex',
      summary: 'Done',
      timestamp: 3_000_000,
    })!;
    dispatchAttentionNotice(bgNotice, { ...defaultV10Preferences, desktopNotifications: true, notificationSound: false, notifyOnlyWhenUnfocused: true });
    expect(notify).toHaveBeenCalledTimes(1);

    sendTestNotification('completed');
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls[1]?.[2]).toMatchObject({ silent: true });
  });

  it('reads and clamps notification preferences safely', () => {
    const store = new Map<string, string>();
    store.set('hm.v10.html-native.settings', JSON.stringify({
      desktopNotifications: false,
      notificationSound: true,
      notifyOnlyWhenUnfocused: true,
      notificationVolume: 1.8,
    }));
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
    });
    expect(readV10Preferences()).toMatchObject({
      desktopNotifications: false,
      notificationSound: true,
      notifyOnlyWhenUnfocused: true,
      notificationVolume: 1,
    });
  });
});
