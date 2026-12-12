import crypto from 'node:crypto';
import path from 'node:path';
import { SessionDataClient } from '../../core/session-data-client.js';
import { resolveDriverForScope } from '../../core/driver-peer-router.js';
import type { SessionManager } from '../../core/session-manager.js';
import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import {
  createSessionCollaborationPlugin,
  SESSION_COLLABORATION_DEFAULT_PLUGIN_ID,
} from '../session-collaboration-default/index.js';
import { requireKernelRuntime } from './_kernel-runtime.js';

export function apply(ctx: HostPluginContext, config: Readonly<Record<string, unknown>>): void {
  const kernel = requireKernelRuntime(ctx, SESSION_COLLABORATION_DEFAULT_PLUGIN_ID);
  const dataClient = new SessionDataClient(kernel.pluginManager);
  const getSm = () => ctx.host?.get<SessionManager>('session.manager.internal');
  const plugin = createSessionCollaborationPlugin({
    registry: kernel.registry,
    getPluginManager: () => kernel.pluginManager,
    bridge: {
      emitCanonical: async (sessionId, type, payload, turnId) => {
        const sm = getSm();
        if (sm) return await sm.emitCanonicalAsync(sessionId, type, payload, turnId ?? null);
        const ev = await dataClient.appendEvent({
          sessionId,
          type,
          payload,
          turnId: turnId ?? null,
        });
        return {
          sessionId: ev.sessionId,
          seq: ev.seq,
          type: ev.type as import('@harnessmate/protocol').CanonicalEventType,
          turnId: ev.turnId,
          payload: ev.payload,
          createdAt: ev.createdAt,
        };
      },
      createSession: async (req) => {
        const sm = getSm();
        if (!sm) throw new Error('Session runtime is unavailable');
        return sm.createSession(req);
      },
      deleteSession: async (id) => {
        const sm = getSm();
        if (!sm) throw new Error('Session runtime is unavailable');
        return sm.deleteSession(id);
      },
      addWorkspace: async (rootPath, name) => {
        const sm = getSm();
        if (sm) return sm.addWorkspace(rootPath, name);
        const resolved = path.resolve(rootPath);
        const existing = await dataClient.getWorkspaceByPath(resolved).catch(() => null);
        if (existing) {
          return {
            id: existing.id,
            name: existing.name,
            rootPath: existing.rootPath,
            isGitRepo: existing.isGitRepo,
            gitBranch: existing.gitBranch ?? null,
            createdAt: existing.createdAt,
          };
        }
        const created = await dataClient.createWorkspace({
          id: `ws_${crypto.randomBytes(6).toString('hex')}`,
          name: name?.trim() || path.basename(resolved) || resolved,
          rootPath: resolved,
          isGitRepo: false,
          createdAt: Date.now(),
        });
        return {
          id: created.workspace.id,
          name: created.workspace.name,
          rootPath: created.workspace.rootPath,
          isGitRepo: created.workspace.isGitRepo,
          gitBranch: created.workspace.gitBranch ?? null,
          createdAt: created.workspace.createdAt,
        };
      },
      tryNativeFork: async (source, fromTurnSeq, explicitBoundary) => {
        const sm = getSm();
        const handle = sm?.getRuntimeController()?.getLiveHandle(source.id, source.harnessId);
        let lastTurnId: string | undefined;
        if (source.harnessKind === 'codex') {
          if (!source.nativeSessionId || source.status === 'running' || source.status === 'awaiting_approval') return null;
          if (explicitBoundary) {
            if (!fromTurnSeq) return null;
            const { events } = await dataClient.listEvents({ sessionId: source.id,
              afterSeq: fromTurnSeq - 1, throughSeq: fromTurnSeq, limit: 1 });
            const boundary = events[0];
            if (boundary?.type !== 'turn.completed' || boundary.payload.nativeThreadId !== source.nativeSessionId ||
              typeof boundary.payload.nativeTurnId !== 'string') return null;
            lastTurnId = boundary.payload.nativeTurnId;
          }
          const { adapter } = resolveDriverForScope(kernel.pluginManager, kernel.registry, {
            harnessId: source.harnessId, currentHarnessId: source.harnessId, sessionId: source.id,
            workspaceId: source.workspaceId, store: kernel.kernelDb,
          });
          if (adapter.forkStoredSession) {
            const history = await dataClient.getNativeHistory(source.id, source.nativeSessionId);
            return adapter.forkStoredSession({ cwd: source.cwd, nativeSessionId: source.nativeSessionId,
              nativeHistoryPath: history?.sourcePath ?? undefined, lastTurnId });
          }
        }
        if (handle?.runNativeCommand) {
          const out = await handle.runNativeCommand('fork', source.harnessKind === 'codex' ? lastTurnId ?? '' : source.nativeSessionId ?? '');
          const text = typeof out === 'string' ? out : out.output;
          const trimmed = text.trim();
          if (trimmed && !/\s/.test(trimmed)) return trimmed;
        }
        return null;
      },
      onSessionImported: (importedSession, meta) => {
        kernel.eventBus.publishAttention({
          kind: 'session_updated',
          sessionId: importedSession.id,
          sessionTitle: importedSession.title,
          harnessId: importedSession.harnessId,
          summary: `Imported session (${String(meta.mode ?? 'attach')})`,
          timestamp: Date.now(),
        });
      },
    },
  });
  plugin.apply(ctx, config);
}
