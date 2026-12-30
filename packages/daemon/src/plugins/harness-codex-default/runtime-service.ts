import {
  CODEX_RUNTIME_CONTRACT,
  CODEX_RUNTIME_CONTRACT_VERSION,
  CodexReviewTargetSchema,
  CodexThreadUpdateSchema,
  type CodexRuntimeServiceV1,
  type CodexSessionActivity,
} from '@harnessmate/plugin-api';
import { resolveDriverForScope } from '../../core/driver-peer-router.js';
import { findSessionWithProvider, resolveSessionRuntimeProvider } from '../../core/session-peer-router.js';
import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import type { KernelRuntimeBag } from '../bundled-entries/_kernel-runtime.js';
import {
  aggregateCodexDesktopData,
  readCodexSubagentTranscript,
  resolveDefaultCodexHome,
} from './desktop-inspector.js';

const activityKinds = {
  'ext:codex.plan': 'plan',
  'ext:codex.goal': 'goal',
  'ext:codex.review': 'review',
} as const;

function isValidCursor(cursor: unknown): cursor is string | undefined {
  return cursor === undefined || (typeof cursor === 'string' && cursor.length <= 8192);
}

export function registerCodexRuntime(ctx: HostPluginContext, kernel: KernelRuntimeBag, instanceId: string): void {
  let active = true;

  async function findCodexSession(sessionId: string) {
    if (!active || typeof sessionId !== 'string' || !sessionId) return null;
    const found = await findSessionWithProvider(kernel.pluginManager, sessionId);
    if (!active || !found || found.session.harnessKind !== 'codex') return null;
    const driver = resolveDriverForScope(kernel.pluginManager, kernel.registry, {
      harnessId: found.session.harnessId,
      currentHarnessId: found.session.harnessId,
      sessionId,
      workspaceId: found.session.workspaceId,
      store: kernel.kernelDb,
    });
    return driver.providerInstanceId === instanceId ? { ...found, driver } : null;
  }

  const unavailable = () => ({ ok: false as const, error: {
    code: 'not_supported', message: '此会话未绑定到当前 Codex 驱动实例',
  } });

  const service: CodexRuntimeServiceV1 = {
    async getSessionState(request) {
      const found = await findCodexSession(request?.sessionId);
      if (!found) return unavailable();
      const { session, provider } = found;
      const page = await provider.service.listTurnItems({
        sessionId: session.id, blockTypes: Object.keys(activityKinds), limit: 2000,
      });
      if (!page.ok) return page;
      if (!active) return unavailable();
      const activity: CodexSessionActivity[] = [];
      for (const item of page.value.items) {
        const kind = activityKinds[item.blockType as keyof typeof activityKinds];
        if (!kind || item.instanceId !== session.harnessId || item.payload?.nativeThreadId !== session.nativeSessionId) continue;
        activity.push({ itemId: item.itemId, turnId: item.turnId, kind, title: item.title, text: item.textBody,
          status: item.status, updatedAt: item.updatedAt, details: item.payload });
      }
      activity.sort((a, b) => b.updatedAt - a.updatedAt);
      return { ok: true, value: { sessionId: session.id, status: session.status, permissionMode: session.permissionMode,
        nativeThreadId: session.nativeSessionId, activity: activity.slice(0, 24) } };
    },
    async startReview(request) {
      const parsed = CodexReviewTargetSchema.safeParse(request?.target);
      if (!parsed.success || typeof request?.requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(request.requestId)) {
        return { ok: false, error: { code: 'invalid_request', message: '需要有效的 Codex 审阅目标和请求 ID' } };
      }
      const found = await findCodexSession(request.sessionId);
      if (!found) return unavailable();
      const { session, provider } = found;
      const target = parsed.data;
      const title = target.type === 'baseBranch' ? `审阅相对 ${target.branch} 的改动`
        : target.type === 'commit' ? `审阅提交 ${target.sha}` : '审阅未提交的改动';
      return resolveSessionRuntimeProvider(kernel.pluginManager, { sessionId: session.id, workspaceId: session.workspaceId })
        .service.sendTurn({ sessionId: session.id, requestId: request.requestId, text: title,
          dataInstanceId: provider.instanceId, driverProviderInstanceId: instanceId,
          harnessId: session.harnessId, requireCurrentHarness: true, renewDriverConnection: true, omitHandoff: true,
          cliCommand: `/review ${JSON.stringify(target)}` });
    },
    async listThreads(request) {
      if (!isValidCursor(request?.cursor)) {
        return { ok: false, error: { code: 'invalid_request', message: '无效的线程分页游标' } };
      }
      const found = await findCodexSession(request?.sessionId);
      if (!found?.driver.adapter.listStoredSessions) return unavailable();
      const value = await found.driver.adapter.listStoredSessions({ cwd: found.session.cwd,
        cursor: request.cursor, archived: request.archived === true });
      return active ? { ok: true, value } : unavailable();
    },
    async updateThread(request) {
      const parsed = CodexThreadUpdateSchema.safeParse(request?.update);
      if (!parsed.success || typeof request?.threadId !== 'string' || !/^[a-zA-Z0-9_-]{1,120}$/.test(request.threadId)) {
        return { ok: false, error: { code: 'invalid_request', message: '无效的 Codex 线程操作' } };
      }
      const found = await findCodexSession(request.sessionId);
      if (!found?.driver.adapter.updateStoredThread) return unavailable();
      if (request.threadId === found.session.nativeSessionId && ['running', 'awaiting_approval'].includes(found.session.status)) {
        return { ok: false, error: { code: 'conflict', message: '请等待当前 Codex 轮次结束' } };
      }
      await found.driver.adapter.updateStoredThread({ cwd: found.session.cwd, threadId: request.threadId, update: parsed.data });
      return active ? { ok: true, value: { threadId: request.threadId } } : unavailable();
    },
    async listMcpStatus(request) {
      if (!isValidCursor(request?.cursor)) {
        return { ok: false, error: { code: 'invalid_request', message: '无效的 MCP 分页游标' } };
      }
      const found = await findCodexSession(request?.sessionId);
      if (!found?.driver.adapter.listCodexMcpStatus) return unavailable();
      const value = await found.driver.adapter.listCodexMcpStatus({ cwd: found.session.cwd, cursor: request.cursor });
      return active ? { ok: true, value } : unavailable();
    },
  };

  ctx.provide(CODEX_RUNTIME_CONTRACT, service, { version: CODEX_RUNTIME_CONTRACT_VERSION });

  // Codex Desktop Workbench inspection route (`/api/v1/plugin-instances/:id/routes/desktop`)
  ctx.routes?.register(
    '/desktop',
    async (req) => {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const action = String(req.query.action ?? body.action ?? 'snapshot');
      const sessionId = String(req.query.sessionId ?? body.sessionId ?? '');
      const found = await findCodexSession(sessionId);
      if (!found) {
        return { status: 404, body: { ok: false, error: { code: 'not_found', message: '未找到绑定的 Codex 会话' } } };
      }
      const { session, provider, driver } = found;
      const configuredInst = kernel.config.harnessInstances?.find(
        (inst) => inst.driverId === 'codex' && inst.instanceId === driver.adapter.id,
      );
      const codexHome = resolveDefaultCodexHome(configuredInst?.homeDir);

      if (action === 'subagent-transcript') {
        const threadId = String(req.query.threadId ?? body.threadId ?? '');
        if (!threadId) {
          return { status: 400, body: { ok: false, error: { code: 'invalid_request', message: '缺少 threadId' } } };
        }
        const transcript = readCodexSubagentTranscript(codexHome, session.nativeSessionId, threadId);
        return { status: 200, body: { ok: true, value: { threadId, ...transcript } } };
      }

      const page = await provider.service.listTurnItems({
        sessionId: session.id,
        blockTypes: [
          ...Object.keys(activityKinds),
          'ext:codex.subagent',
          'ext:codex.context_telemetry',
        ],
        limit: 2000,
      });
      if (!page.ok) {
        return { status: 500, body: { ok: false, error: page.error } };
      }
      const activity: CodexSessionActivity[] = [];
      for (const item of page.value.items) {
        const kind = activityKinds[item.blockType as keyof typeof activityKinds];
        if (!kind || item.instanceId !== session.harnessId || item.payload?.nativeThreadId !== session.nativeSessionId) continue;
        activity.push({
          itemId: item.itemId,
          turnId: item.turnId,
          kind,
          title: item.title,
          text: item.textBody,
          status: item.status,
          updatedAt: item.updatedAt,
          details: item.payload,
        });
      }
      activity.sort((a, b) => b.updatedAt - a.updatedAt);
      const desktop = aggregateCodexDesktopData({
        sessionHarnessId: session.harnessId,
        nativeThreadId: session.nativeSessionId,
        items: page.value.items,
        codexHome,
        cwd: session.cwd,
      });
      return {
        status: 200,
        body: {
          ok: true,
          value: {
            sessionId: session.id,
            status: session.status,
            permissionMode: session.permissionMode,
            model: session.actualModel ?? session.model,
            reasoningEffort: session.reasoningEffort,
            nativeThreadId: session.nativeSessionId,
            activity: activity.slice(0, 24),
            ...desktop,
          },
        },
      };
    },
    { auth: 'local' },
  );

  ctx.effect(() => () => { active = false; });
}
