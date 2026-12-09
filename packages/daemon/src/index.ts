import { createDaemon } from './server/app.js';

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
      if (message !== null && typeof message === 'object' && 'type' in message && message.type === 'harnessmate:daemon-stop') {
        shutdown();
      }
    });
    // The Electron host may itself crash or be forcibly terminated.
    process.once('disconnect', shutdown);
    if (!process.connected) shutdown();
  }

  const { host, port } = await startup;
  if (stopping) return;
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
