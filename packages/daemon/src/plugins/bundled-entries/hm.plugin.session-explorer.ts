import crypto from 'node:crypto';
import path from 'node:path';
import type { SessionManager } from '../../core/session-manager.js';
import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import {
  createSessionCollaborationPlugin,
  SESSION_COLLABORATION_DEFAULT_PLUGIN_ID,
} from '../session-collaboration-default/index.js';
import { requireKernelRuntime } from './_kernel-runtime.js';

export function apply(ctx: HostPluginContext, config: Readonly<Record<string, unknown>>): void {
  const kernel = requireKernelRuntime(ctx, SESSION_COLLABORATION_DEFAULT_PLUGIN_ID);
  const store = kernel.getStoreView();
  const getSm = () => ctx.host?.get<SessionManager>('session.manager.internal');
  const plugin = createSessionCollaborationPlugin({
    store,
    registry: kernel.registry,
    getPluginManager: () => kernel.pluginManager,
    bridge: {
      emitCanonical: (sessionId, type, payload, turnId) => {
        const sm = getSm();
        if (!sm) throw new Error('Session runtime is unavailable');
        return sm.emitCanonical(sessionId, type, payload, turnId ?? null);
      },
      createSession: async (req) => {
        const sm = getSm();
        if (!sm) throw new Error('Session runtime is unavailable');
        return sm.createSession(req);
      },
      addWorkspace: async (rootPath, name) => {
        const sm = getSm();
        if (sm) return sm.addWorkspace(rootPath, name);
        const resolved = path.resolve(rootPath);
        const existing = store.getWorkspaceByPath(resolved);
        if (existing) return existing;
        return store.createWorkspace({
          id: `ws_${crypto.randomBytes(6).toString('hex')}`,
          name: name?.trim() || path.basename(resolved) || resolved,
          rootPath: resolved,
          isGitRepo: false,
          createdAt: Date.now(),
        });
      },
      tryNativeFork: async (source) => {
        const sm = getSm();
        const handle = sm?.getRuntimeController()?.getLiveHandle(source.id, source.harnessId);
        if (handle?.runNativeCommand) {
          const out = await handle.runNativeCommand('fork', source.nativeSessionId ?? '');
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
