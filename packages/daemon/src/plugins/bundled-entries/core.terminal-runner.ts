import path from 'node:path';
import {
  PEER_CONTRACTS,
  type ServiceMethodResult,
  type TerminalRunnerServiceV1,
  type WorkspaceFilesServiceV1,
} from '@harnessmate/plugin-api';
import { readWorkspaceFilePreview, searchWorkspaceFiles } from '../../core/attachment-service.js';
import { WorkspaceTerminalRunner } from '../../core/terminal-service.js';
import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';

function peerOk<T>(value: T): ServiceMethodResult<T> {
  return { ok: true, value };
}

function peerErr(err: unknown, fallbackCode = 'conflict'): ServiceMethodResult<never> {
  return { ok: false, error: { code: fallbackCode, message: err instanceof Error ? err.message : String(err) } };
}

export function apply(ctx: HostPluginContext): void {
  const runner = new WorkspaceTerminalRunner();
  ctx.effect(() => () => {
    void runner.dispose().catch(() => {});
  });

  const runnerPeer: TerminalRunnerServiceV1 = {
    async run(req) {
      try {
        const res = await runner.run(req.cwd, req.command, req.timeoutMs);
        const combined = [res.stdout, res.stderr].filter(Boolean).join('\n');
        return peerOk({
          exitCode: res.exitCode,
          stdout: res.stdout,
          stderr: res.stderr,
          output: combined,
          durationMs: res.durationMs,
          timedOut: res.timedOut,
          backend: process.platform === 'win32' ? 'powershell' : 'sh',
        });
      } catch (err) {
        return peerErr(err);
      }
    },
  };

  const filesPeer: WorkspaceFilesServiceV1 = {
    async search(req) {
      try {
        const files = searchWorkspaceFiles(req.cwd, req.query ?? '', req.limit ?? 120);
        return peerOk({
          files: files.map((f) => ({ ...f, path: f.fullPath })),
        });
      } catch (err) {
        return peerErr(err);
      }
    },
    async read(req) {
      try {
        const preview = readWorkspaceFilePreview(req.cwd, req.path);
        return peerOk({
          ...preview,
          path: path.resolve(req.cwd, preview.relativePath),
          lineCount: preview.content ? preview.content.split(/\r?\n/).length : 0,
          isBinary: false,
          previewable: true,
        });
      } catch (err) {
        return peerErr(err, 'invalid_request');
      }
    },
  };

  ctx.provide('terminal', {
    runCommand: (req: { cwd: string; command: string; timeoutMs?: number }) =>
      runner.run(req.cwd, req.command, req.timeoutMs),
  });
  ctx.provide('files', {
    search: (cwd: string, query?: string, limit?: number) => searchWorkspaceFiles(cwd, query ?? '', limit ?? 120),
    read: (cwd: string, filePath: string) => readWorkspaceFilePreview(cwd, filePath),
  });
  ctx.provide(PEER_CONTRACTS.terminalRunner, runnerPeer, {
    version: '1.0.0',
    metadata: { title: '工作区单次命令执行器' },
  });
  ctx.provide(PEER_CONTRACTS.workspaceFiles, filesPeer, {
    version: '1.0.0',
    metadata: { title: '工作区文件搜索与读取' },
  });

  ctx.routes?.register('/status', () => ({
    status: 200,
    body: {
      ok: true,
      instanceId: ctx.instanceId ?? 'core.terminal-runner',
      activeCommands: runner.activeCount(),
    },
  }));
  ctx.routes?.register('/run', async (req) => ({
    status: 200,
    body: await runnerPeer.run((req.body ?? {}) as { cwd: string; command: string; timeoutMs?: number }),
  }));
  ctx.routes?.register('/files', async (req) => ({
    status: 200,
    body: await filesPeer.search((req.body ?? req.query) as { cwd: string; query?: string; limit?: number }),
  }));
  ctx.routes?.register('/file-read', async (req) => ({
    status: 200,
    body: await filesPeer.read((req.body ?? req.query) as { cwd: string; path: string }),
  }));
}
