import { createDaemon } from './server/app.js';
import { createPagePlugin, type DesktopEditRequest } from './plugins/desktop-plugin-edits.js';

async function main(): Promise<void> {
  const nativeTrial = process.env.HARNESSMATE_AGY_NATIVE_RUNTIME === '1';
  const daemon = createDaemon({
    pluginSafeMode: process.argv.includes('--safe-mode'),
    nativeFeatureFlags: nativeTrial
      ? { enabled: true, nativeLifecycle: true, nativePermissions: true, nativeCommands: true }
      : undefined,
  });

  const startup = daemon.start();
  let stopping = false;
  const shutdown = (): void => {
    if (stopping) return;
    stopping = true;
    void (async () => {
      try {
        await startup;
      } catch {
        // The main startup error path reports the original failure.
        return;
      }
      try {
        await daemon.stop();
        process.exit(0);
      } catch (error) {
        console.error('Daemon shutdown failed:', error);
        process.exit(1);
      }
    })();
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  if (process.send) {
    process.on('message', (message: unknown) => {
      if (!stopping && message && typeof message==='object' && 'type' in message && message.type==='harnessmate:plugin-decision') {
        const decision=message as {requestId?:string;decision?:string};
        if (decision.requestId) daemon.pluginManager.desktopImports.decide(decision.requestId,decision.decision);
      }
      if (message !== null && typeof message === 'object' && 'type' in message && message.type === 'harnessmate:daemon-stop') {
        shutdown();
      }
      if (!stopping && message && typeof message === 'object' && 'type' in message && message.type === 'harnessmate:plugin-edit') {
        const { requestId, request } = message as unknown as {
          requestId: string; request: DesktopEditRequest
            | { action: 'create' | 'inspect-local'; directory: string }
            | { action: 'list-customized' | 'rollback-all' | 'reset-all' | 'scan-inbox' | 'get-inbox-dir' }
            | { action: 'set-inbox-dir'; directory: string | null }
            | { action: 'cancel-inbox' | 'archive-inbox'; sourcePath: string }
            | { action: 'install-inbox'; sourcePath: string; digest: string; expected: string | null; peer?: boolean }
            | { action:'install-local' | 'watch-local'; id:string; directory:string; digest:string; expected:string|null; peer?:boolean };
        };
        const reply = (data: object) => {
          if (process.connected) process.send?.({ type: 'harnessmate:plugin-result', requestId, ...data }, () => {});
        };
        void startup.then(async () => {
          if (request.action === 'scan-inbox') return daemon.pluginManager.scanPluginInbox();
          if (request.action === 'get-inbox-dir') return { inboxDir: daemon.pluginManager.getPluginInboxDir() };
          if (request.action === 'set-inbox-dir') return daemon.pluginManager.setPluginInboxDir(request.directory);
          if (request.action === 'install-inbox') {
            return daemon.pluginManager.installPluginInbox({
              sourcePath: request.sourcePath,
              digest: request.digest,
              expected: request.expected,
              peer: request.peer === true,
            });
          }
          if (request.action === 'cancel-inbox') return daemon.pluginManager.cancelPluginInbox(request.sourcePath);
          if (request.action === 'archive-inbox') return daemon.pluginManager.archivePluginInbox(request.sourcePath);
          if (request.action === 'list-customized') return daemon.pluginManager.listCustomizedBundledPlugins();
          if (request.action === 'rollback-all' || request.action === 'reset-all') {
            return daemon.pluginManager.desktopRecoveryBatch(request.action);
          }
          if (request.action === 'inspect-local') return daemon.pluginManager.desktopPreview(request.directory);
          if (request.action === 'install-local' || request.action === 'watch-local') {
            return daemon.pluginManager.desktopImport(request, request.action === 'watch-local', request.peer===true);
          }
          if (request.action !== 'create') return daemon.pluginManager.desktopEdit(request as DesktopEditRequest);
          if (process.argv.includes('--safe-mode')) throw new Error('请先退出安全模式');
          const project = createPagePlugin(request.directory);
          await daemon.pluginManager.linkDevPlugin(project.directory);
          return project;
        }).then(result => reply({ result }), error => reply({ error: error instanceof Error ? error.message : String(error) }));
      }
    });
    // The Electron host may itself crash or be forcibly terminated.
    process.once('disconnect', shutdown);
    if (!process.connected) shutdown();
  }

  const { host, port } = await startup;
  if (stopping) return;
  daemon.pluginManager.setInboxChangeListener(() => {
    if (!process.connected) return;
    try {
      const scan = daemon.pluginManager.scanPluginInbox();
      process.send?.({
        type: 'harnessmate:plugin-inbox-changed',
        readyCount: scan.readyCount,
        scannedAt: scan.scannedAt,
        inboxDir: scan.hostBaseline.inboxDir,
      }, () => {});
    } catch { /* ignore */ }
  });
  daemon.pluginManager.startInboxWatch();
  process.send?.({ type: 'harnessmate:daemon-ready', port }, (error) => {
    if (error) shutdown();
  });
  console.log(
    JSON.stringify({
      event: 'daemon.ready',
      desktopId: daemon.config.desktopId,
      desktopName: daemon.config.desktopName,
      host,
      port,
      lanEnabled: daemon.config.lanEnabled,
      dataDir: daemon.paths.dataDir,
    }),
  );
}

void main().catch((err) => {
  console.error('Fatal daemon error:', err);
  process.exit(1);
});
