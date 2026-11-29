import type {
  Session,
  SessionTaskState,
  SessionTriageState,
  TriageSnoozeExpired,
} from '@harnessmate/protocol';
import type { DaemonEventBus } from '../../core/event-bus.js';
import type { SessionChangeFeedService } from '../../core/session-change-feed.js';
import type { PluginManager } from '../../plugins/plugin-manager.js';

export const LEDGER = 'session.ledger.v1';
export const SUMMARY = 'session.summary.v1';
export const INBOX = 'session.inbox.v1';
export const SNOOZE = 'session.snooze.v1';
export const NOTIFICATIONS = 'session.notifications.v1';

export interface SessionNotificationIntent {
  kind: 'approval' | 'snooze';
  sessionId: string;
  identity: string;
  summary?: string;
}

export interface SessionAssistanceDependencies {
  plugins(): PluginManager;
  changes: SessionChangeFeedService;
  events: DaemonEventBus;
  readLedger(session: Session): Promise<SessionTaskState | null>;
  ledgerUpdated(state: SessionTaskState): void;
  inboxUpdated(state: SessionTriageState, event?: TriageSnoozeExpired): void;
  report(error: unknown): void;
}
