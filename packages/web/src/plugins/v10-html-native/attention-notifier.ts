import { useEffect } from 'react';
import type { AttentionItem } from '@harnessmate/protocol';
import { publicDaemonOrigin } from './desk-api';
import { playNotificationSound, type NotificationSoundKind } from './notification-sound';
import { readV10Preferences, type V10Preferences } from './tools-preferences';

const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000] as const;
const MAX_DEDUPE_KEYS = 256;
const COHORT_FOLLOWUP_DEDUPE_MS = 5000;
const deliveredKeys = new Set<string>();
const recentCohortNoticeBySession = new Map<string, number>();

export const V10_IN_APP_ATTENTION_EVENT = 'hm:v10-attention-banner';

export function resetAttentionNotifierDedupeForTest(): void {
  deliveredKeys.clear();
  recentCohortNoticeBySession.clear();
}

export function isActionableWakeupNotice(summary: string | null | undefined): boolean {
  const text = (summary ?? '').trim();
  if (!text) return false;
  return /跳过自动唤醒|consumer_agy_policy|automatic follow-up was not confirmed/i.test(text);
}

function resolveLocalWsUrl(): string | null {
  try {
    const origin = publicDaemonOrigin();
    return `${origin.replace(/^http/i, 'ws')}/api/v1/ws`;
  } catch {
    return null;
  }
}

export interface FormattedAttentionNotice {
  key: string;
  sound: NotificationSoundKind;
  title: string;
  body: string;
  sessionId: string;
  approvalId?: string;
  eventKind?: 'approval_needed' | 'cohort_finished' | 'turn_completed' | 'wakeup_skipped';
}

export function formatAttentionNotice(item: AttentionItem): FormattedAttentionNotice | null {
  const sessionTitle = item.sessionTitle?.trim() || '会话';
  if (item.kind === 'approval_needed') {
    const summary = item.summary?.trim() || '有操作等待你确认';
    const key = `approval_needed:${item.sessionId}:${item.approvalId ?? Math.floor(item.timestamp / 2000)}`;
    return {
      key,
      sound: 'approval',
      title: 'HarnessMate · 需要审批',
      body: `${sessionTitle} · ${summary}`,
      sessionId: item.sessionId,
      eventKind: 'approval_needed',
      ...(item.approvalId ? { approvalId: item.approvalId } : {}),
    };
  }
  if (item.kind === 'cohort_finished') {
    return {
      key: `cohort:${item.sessionId}:${item.timestamp}:${item.summary}`,
      sound: 'completed',
      title: 'HarnessMate · 子任务已结束',
      body: sessionTitle + ' · ' + item.summary,
      sessionId: item.sessionId,
      eventKind: 'cohort_finished',
    };
  }
  if (item.kind === 'session_updated' && isActionableWakeupNotice(item.summary)) {
    return {
      key: `wakeup_skipped:${item.sessionId}:${Math.floor(item.timestamp / 5000)}:${item.summary}`,
      sound: 'completed',
      title: 'HarnessMate · 子任务完成（需手动继续）',
      body: `${sessionTitle} · ${item.summary}`,
      sessionId: item.sessionId,
      eventKind: 'wakeup_skipped',
    };
  }
  if (item.kind === 'turn_completed') {
    const key = `turn_completed:${item.sessionId}:${Math.floor(item.timestamp / 2000)}`;
    const engineLabel = item.harnessId?.trim();
    return {
      key,
      sound: 'completed',
      title: 'HarnessMate · 任务已完成',
      body: engineLabel ? `${sessionTitle}（${engineLabel}）已回复完成` : `${sessionTitle} 已回复完成`,
      sessionId: item.sessionId,
      eventKind: 'turn_completed',
    };
  }
  return null;
}

function recordDelivered(key: string): boolean {
  if (deliveredKeys.has(key)) return false;
  deliveredKeys.add(key);
  while (deliveredKeys.size > MAX_DEDUPE_KEYS) {
    const oldest = deliveredKeys.values().next().value;
    if (oldest === undefined) break;
    deliveredKeys.delete(oldest);
  }
  return true;
}

function isWindowBackground(): boolean {
  if (typeof document === 'undefined') return false;
  if (document.hidden) return true;
  if (typeof document.hasFocus === 'function' && !document.hasFocus()) return true;
  return false;
}

export function dispatchAttentionNotice(
  notice: FormattedAttentionNotice,
  prefs: V10Preferences = readV10Preferences(),
  opts?: { force?: boolean; now?: number },
): void {
  const now = opts?.now ?? Date.now();
  if (!opts?.force) {
    if (!recordDelivered(notice.key)) return;
    if (
      typeof window !== 'undefined' &&
      (notice.eventKind === 'cohort_finished' || notice.eventKind === 'wakeup_skipped')
    ) {
      window.dispatchEvent(new CustomEvent(V10_IN_APP_ATTENTION_EVENT, { detail: { notice } }));
    }
    if (notice.eventKind === 'cohort_finished' && notice.sessionId) {
      recentCohortNoticeBySession.set(notice.sessionId, now);
    }
    if (notice.eventKind === 'wakeup_skipped' && notice.sessionId) {
      const recentCohortAt = recentCohortNoticeBySession.get(notice.sessionId);
      if (recentCohortAt !== undefined && now - recentCohortAt < COHORT_FOLLOWUP_DEDUPE_MS) {
        return;
      }
    }
    if (!prefs.desktopNotifications && !prefs.notificationSound) return;
    if (prefs.notifyOnlyWhenUnfocused && !isWindowBackground()) return;
  }

  if (prefs.desktopNotifications || opts?.force) {
    const bridge = typeof window !== 'undefined' ? window.harnessMateBridge : undefined;
    // Always pass silent: true so Windows never plays its built-in notification sound.
    bridge?.notify(notice.title, notice.body, {
      silent: true,
      sessionId: notice.sessionId,
      ...(notice.approvalId ? { approvalId: notice.approvalId } : {}),
    });
  }

  if (prefs.notificationSound || opts?.force) {
    void playNotificationSound(notice.sound, prefs.notificationVolume);
  }
}

export function sendTestNotification(kind: NotificationSoundKind, volume?: number): void {
  const prefs = readV10Preferences();
  const effectiveVolume = typeof volume === 'number' ? volume : prefs.notificationVolume;
  const notice: FormattedAttentionNotice =
    kind === 'approval'
      ? {
          key: `test:approval:${Date.now()}`,
          sound: 'approval',
          title: 'HarnessMate · 需要审批（测试）',
          body: '示例会话 · 这是一条静音 Windows 通知 + 自定义审批提示音测试。',
          sessionId: '',
        }
      : {
          key: `test:completed:${Date.now()}`,
          sound: 'completed',
          title: 'HarnessMate · 任务已完成（测试）',
          body: '示例会话 · 这是一条静音 Windows 通知 + 自定义完成提示音测试。',
          sessionId: '',
        };
  dispatchAttentionNotice(
    notice,
    { ...prefs, notificationVolume: effectiveVolume },
    { force: true },
  );
}

/**
 * Subscribes globally to daemon `subscribe_attention` WebSocket frames so task
 * completions and approval requests notify immediately even for background
 * sessions or while the desktop window is minimized/hidden.
 */
export function useAttentionNotifier(enabled: boolean): void {
  useEffect(() => {
    if (!enabled || typeof WebSocket !== 'function' || typeof window === 'undefined') return;
    const wsUrl = resolveLocalWsUrl();
    if (!wsUrl) return;

    let closed = false;
    let socket: WebSocket | null = null;
    let reconnectAttempt = 0;
    let reconnectTimer: number | null = null;

    const scheduleReconnect = () => {
      if (closed || reconnectTimer !== null) return;
      const delay = RECONNECT_DELAYS_MS[Math.min(reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)] ?? 8000;
      reconnectAttempt += 1;
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, delay);
    };

    const connect = () => {
      if (closed) return;
      let ws: WebSocket;
      try {
        ws = new WebSocket(wsUrl);
      } catch {
        scheduleReconnect();
        return;
      }
      socket = ws;
      let subscribed = false;

      ws.onopen = () => {
        if (closed || socket !== ws || ws.readyState !== WebSocket.OPEN) return;
        try {
          ws.send(JSON.stringify({ op: 'authenticate' }));
        } catch {
          // reconnect on close
        }
      };

      ws.onmessage = (msgEvent) => {
        if (closed || socket !== ws || typeof msgEvent.data !== 'string') return;
        let frame: Record<string, unknown>;
        try {
          frame = JSON.parse(msgEvent.data) as Record<string, unknown>;
        } catch {
          return;
        }
        if (frame.op === 'hello') {
          reconnectAttempt = 0;
          if (!subscribed && ws.readyState === WebSocket.OPEN) {
            subscribed = true;
            try {
              ws.send(JSON.stringify({ op: 'subscribe_attention' }));
            } catch {
              // reconnect on close
            }
          }
          return;
        }
        if (frame.op === 'attention' && frame.item && typeof frame.item === 'object') {
          const notice = formatAttentionNotice(frame.item as AttentionItem);
          if (notice) dispatchAttentionNotice(notice);
        }
      };

      ws.onclose = () => {
        if (socket !== ws) return;
        socket = null;
        scheduleReconnect();
      };

      ws.onerror = () => {
        // onclose handles reconnect
      };
    };

    connect();

    return () => {
      closed = true;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      const current = socket;
      socket = null;
      if (current) {
        try {
          current.close();
        } catch {
          // ignore
        }
      }
    };
  }, [enabled]);
}
