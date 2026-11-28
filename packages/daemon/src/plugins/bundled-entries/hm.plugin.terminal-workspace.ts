import {
  PEER_CONTRACTS,
  type GitWorkspaceServiceV1,
  type ServiceMethodResult,
  type TerminalWorkspaceServiceV1,
} from '@harnessmate/plugin-api';
import { SessionDataClient } from '../../core/session-data-client.js';
import { TerminalWorkspaceService } from '../../core/terminal-workspace-service.js';
import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import type { GitService } from '../git-inspector/git-service-facade.js';
import { requireKernelRuntime } from './_kernel-runtime.js';

function peerOk<T>(value: T): ServiceMethodResult<T> {
  return { ok: true, value };
}

function peerErr(err: unknown, fallbackCode = 'conflict'): ServiceMethodResult<never> {
  return { ok: false, error: { code: fallbackCode, message: err instanceof Error ? err.message : String(err) } };
}

export function apply(ctx: HostPluginContext): void {
  const kernel = requireKernelRuntime(ctx, 'hm.plugin.terminal-workspace');
  const dataClient = new SessionDataClient(kernel.pluginManager);
  const svc = new TerminalWorkspaceService(dataClient, { initialActive: true });
  svc.attachGitService(() => ctx.get<GitService>('git'));
  svc.attachWorktreeLister(async (repoRoot) => {
    try {
      const peer = ctx.get<GitWorkspaceServiceV1>(PEER_CONTRACTS.gitWorkspace);
      if (peer && typeof peer.listWorktrees === 'function') {
        const res = await peer.listWorktrees({ repoRoot });
        if (res.ok) return res.value.worktrees.map((w) => ({ path: w.path }));
      }
    } catch {
      // fallback
    }
    const legacy = ctx.get<GitService>('git');
    if (legacy) {
      const list = await legacy.listWorktrees(repoRoot);
      return list.map((w) => ({ path: w.path }));
    }
    return [];
  });
  svc.setPluginActive(true);

  const peer: TerminalWorkspaceServiceV1 = {
    async listTerminals(req) {
      try {
        return peerOk({
          terminals: svc.listTerminals(req.workspaceId, req.cwd) as unknown as Record<string, unknown>[],
          ptyAvailable: svc.isPtyAvailable(),
        });
      } catch (err) {
        return peerErr(err);
      }
    },
    async openTerminal(req) {
      try {
        const opened = await svc.openTerminal(req.workspaceId, {
          cwd: req.cwd,
          title: req.title,
          cols: req.cols,
          rows: req.rows,
        });
        return peerOk({ terminal: opened.terminal as unknown as Record<string, unknown> });
      } catch (err) {
        return peerErr(err);
      }
    },
    async writeInput(req) {
      try {
        svc.writeInput(req.terminalId, req.data);
        return peerOk({ ok: true });
      } catch (err) {
        return peerErr(err);
      }
    },
    async resizeTerminal(req) {
      try {
        svc.resizeTerminal(req.terminalId, req.cols, req.rows);
        return peerOk({ ok: true });
      } catch (err) {
        return peerErr(err);
      }
    },
    async interruptTerminal(req) {
      try {
        await svc.interruptTerminal(req.terminalId);
        return peerOk({ ok: true });
      } catch (err) {
        return peerErr(err);
      }
    },
    async restartTerminal(req) {
      try {
        const terminal = await svc.restartTerminal(req.terminalId);
        return peerOk({ terminal: terminal as unknown as Record<string, unknown> });
      } catch (err) {
        return peerErr(err);
      }
    },
    async closeTerminal(req) {
      try {
        const closed = await svc.closeTerminal(req.terminalId);
        return peerOk({ closed });
      } catch (err) {
        return peerErr(err);
      }
    },
    async buildContextChip(req) {
      try {
        const chip = svc.createContextChip(req.terminalId, req);
        return peerOk({ chip: chip as unknown as Record<string, unknown> });
      } catch (err) {
        return peerErr(err);
      }
    },
    async pathUsage(req) {
      const matches = svc.listTerminalsUsingPath(req.targetPath);
      return peerOk({
        busy: matches.length > 0,
        terminals: matches.map((t) => ({
          terminalId: t.terminalId,
          title: t.title,
          cwd: t.cwd,
          pid: t.pid ?? undefined,
          instanceId: ctx.instanceId ?? 'hm.plugin.terminal-workspace',
        })),
      });
    },
    async releasePath(req) {
      const res = await svc.releaseTerminalsUnderPath(req.targetPath);
      return peerOk({ closedCount: res.releasedCount, terminalIds: res.terminalIds });
    },
    async getOutputSnapshot(req) {
      const snap = svc.getSnapshot(req.terminalId);
      const tab = svc.getTerminal(req.terminalId);
      if (!snap || !tab) {
        return { ok: false, error: { code: 'not_found', message: `终端不存在: ${req.terminalId}` } };
      }
      return peerOk({
        snapshot: snap.text,
        truncated: snap.truncated,
        status: tab.status,
        exitCode: tab.exitCode ?? null,
      });
    },
  };

  ctx.provide('terminal-workspace', svc);
  ctx.provide(PEER_CONTRACTS.terminalWorkspace, peer, {
    version: '1.0.0',
    metadata: { title: '集成交互终端与上下文胶囊' },
  });

  ctx.routes?.register('/status', () => ({
    status: 200,
    body: {
      ok: true,
      instanceId: ctx.instanceId ?? 'hm.plugin.terminal-workspace',
      ptyAvailable: svc.isPtyAvailable(),
      activeCount: svc.listTerminals().filter((t) => t.status === 'running').length,
    },
  }));
  ctx.routes?.register('/list', async (req) => ({
    status: 200,
    body: await peer.listTerminals((req.body ?? req.query) as { workspaceId: string; cwd?: string }),
  }));
  ctx.routes?.register('/open', async (req) => ({
    status: 200,
    body: await peer.openTerminal((req.body ?? {}) as { workspaceId: string; cwd: string }),
  }));
  ctx.routes?.register('/path-usage', async (req) => ({
    status: 200,
    body: await peer.pathUsage((req.body ?? req.query) as { targetPath: string }),
  }));
  ctx.routes?.register('/release-path', async (req) => ({
    status: 200,
    body: await peer.releasePath((req.body ?? {}) as { targetPath: string; workspaceId?: string }),
  }));
  ctx.routes?.register('/context-chip', async (req) => ({
    status: 200,
    body: await peer.buildContextChip((req.body ?? {}) as { terminalId: string }),
  }));
  ctx.routes?.register('/snapshot', async (req) => ({
    status: 200,
    body: await peer.getOutputSnapshot((req.body ?? req.query) as { terminalId: string }),
  }));

  ctx.effect(() => () => {
    void svc.onPluginDisabled().catch(() => {});
  });
}
