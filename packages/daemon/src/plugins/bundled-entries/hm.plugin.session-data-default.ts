import crypto from 'node:crypto';
import path from 'node:path';
import { HistoryImportAdapter } from '../../core/history-import-adapter.js';
import { SessionChangeFeedService } from '../../core/session-change-feed.js';
import type { SessionManager } from '../../core/session-manager.js';
import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import {
  createDefaultSessionDataPlugin,
  SESSION_DATA_DEFAULT_PLUGIN_ID,
} from '../session-data-default/index.js';
import { requireKernelRuntime } from './_kernel-runtime.js';

export function apply(ctx: HostPluginContext, config: Readonly<Record<string, unknown>>): void {
  const kernel = requireKernelRuntime(ctx, SESSION_DATA_DEFAULT_PLUGIN_ID);
  const store = kernel.getStoreView();
  const changeFeed = new SessionChangeFeedService(store);
  changeFeed.attachPluginHost(kernel.pluginManager.host);

  const historyImportAdapter = new HistoryImportAdapter(store, kernel.registry, changeFeed);
  historyImportAdapter.attachHooks({
    addWorkspace: async (rootPath, name) => {
      const sm = ctx.host?.get<SessionManager>('session.manager.internal');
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
  });

  const plugin = createDefaultSessionDataPlugin({
    store,
    historyImportAdapter,
    changeFeed,
  });
  plugin.apply(ctx, config);

  ctx.provide('session.change-feed.internal', changeFeed, { version: '1.0.0' });
  ctx.provide('history.import-adapter.internal', historyImportAdapter, { version: '1.0.0' });
}
