import { createConnection } from 'node:net';
import { describe, expect, it } from 'vitest';
import { startManagedDaemon } from '../src/daemon-process';

const DAEMON_FIXTURE = `
  const { createServer } = require('node:net');
  const server = createServer((client) => client.end());
  server.listen(0, '127.0.0.1', () => {
    process.send({ type: 'harnessmate:daemon-ready', port: server.address().port });
  });
  process.on('message', (message) => {
    if (message.type !== 'harnessmate:daemon-stop') return;
    // Simulate draining the last runtime task before closing the listener.
    setTimeout(() => server.close(() => {
      process.send({ type: 'fixture-drained' }, () => process.exit(0));
    }), 30);
  });
`;

function connect(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const client = createConnection({ host: '127.0.0.1', port });
    client.once('connect', () => {
      client.end();
      resolve();
    });
    client.once('error', reject);
  });
}

describe('owned daemon lifecycle', () => {
  it('waits for the bound port and drains before normal, idempotent shutdown', async () => {
    const daemon = startManagedDaemon(process.execPath, ['-e', DAEMON_FIXTURE], {
      startTimeoutMs: 3000,
      stopTimeoutMs: 2000,
    });
    const received: unknown[] = [];
    daemon.child.on('message', (message) => received.push(message));

    try {
      const port = await daemon.ready;
      expect(port).toBeGreaterThan(0);
      await connect(port);

      const stopped = daemon.stop();
      expect(daemon.stop()).toBe(stopped);
      await stopped;
      expect(received).toContainEqual({ type: 'fixture-drained' });
      expect(daemon.child.exitCode).toBe(0);
    } finally {
      await daemon.stop();
    }
  });

  it('reports child startup failure with diagnostics instead of waiting 90 seconds', async () => {
    const daemon = startManagedDaemon(process.execPath, ['-e', "console.error('fixture startup failure'); process.exit(1)"]);
    try {
      await expect(daemon.ready).rejects.toThrow('fixture startup failure');
    } finally {
      await daemon.stop();
    }
  });

  it('refuses invalid port values sent in a ready message', async () => {
    const fixture = "process.send({type:'harnessmate:daemon-ready', port:0}, () => process.exit(0))";
    const daemon = startManagedDaemon(process.execPath, ['-e', fixture]);
    try {
      await expect(daemon.ready).rejects.toThrow('无效的监听端口');
    } finally {
      await daemon.stop();
    }
  });

  it('resolves exited with exit code when the daemon terminates unexpectedly after ready', async () => {
    const fixture = `
      const { createServer } = require('node:net');
      const server = createServer((c) => c.end());
      server.listen(0, '127.0.0.1', () => {
        process.send({ type: 'harnessmate:daemon-ready', port: server.address().port }, () => {
          setTimeout(() => process.exit(42), 30);
        });
      });
    `;
    const daemon = startManagedDaemon(process.execPath, ['-e', fixture], { startTimeoutMs: 3000 });
    try {
      const port = await daemon.ready;
      expect(port).toBeGreaterThan(0);
      const info = await daemon.exited;
      expect(info.code).toBe(42);
    } finally {
      await daemon.stop();
    }
  });
});
