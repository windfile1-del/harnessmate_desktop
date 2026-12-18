import { createHash } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  CreateSessionRequestSchema, ResolveApprovalRequestSchema,
  type ApprovalRequest, type HarnessInfo, type Session,
} from '@harnessmate/protocol';
import { resolveDriverForScope } from '../../core/driver-peer-router.js';
import { scrubText } from '../../core/paired-review-policy.js';
import type { SessionManager } from '../../core/session-manager.js';
import {
  httpStatusForPluginError, resolveGitWorkspaceProvider, resolveWorkspaceFilesService,
  unwrapPeerServiceResult,
} from '../../core/w1-service-helpers.js';
import { mintAgyDispatchProvenance } from '../../harnesses/agy/native/wiring/index.js';
import { getRequestPrincipal, type AuthPrincipal } from '../../server/auth.js';
import type { DynamicFastifyRouteRegistrar } from '../../server/kernel-http-router.js';
import { readSessionLedger } from '../../server/routes/session-assistance-compat.js';
import type { KernelRuntimeBag } from '../bundled-entries/_kernel-runtime.js';
import type { GitService } from '../git-inspector/git-service-facade.js';
import { approvedCwd, MobileError, recordedPaths, safeDirectory, safeEvent, safePayload, safeSession } from './mobile-safety.js';

const requestId = z.string().min(1).max(160).regex(/^[^\x00-\x1f\x7f]+$/);
const origin = z.enum(['model', 'human']).default('human');
const createBody = CreateSessionRequestSchema.pick({
  workspaceId: true, title: true, model: true, reasoningEffort: true,
}).extend({
  harnessId: z.string().trim().min(1).max(256),
  permissionMode: z.literal('manual').default('manual'),
  requestId: requestId.optional(), origin,
}).strict();
const turnBody = z.object({
  text: z.string().max(64 * 1024).refine((text) => !!text.trim()),
  requestId, origin, harnessId: z.string().min(1).max(256).optional(),
}).strict();
const approvalBody = ResolveApprovalRequestSchema.pick({ comment: true }).extend({
  decision: z.enum(['allow_once', 'allow_session', 'deny']),
  resolvedBy: z.literal('mobile').optional(),
}).strict();
const gitQuery = z.object({
  instanceId: z.string().max(256).optional(), path: z.string().max(500).optional(),
  staged: z.enum(['true', 'false', '1', '0']).optional(),
}).strict();
const invalid = () => new MobileError(400, 'E_INVALID_REQUEST', '请检查移动端请求参数和版本');
const forbidden = () => new MobileError(403, 'E_PERMISSION_DENIED', '此操作需要在桌面端完成');
const conflict = (reason: string) => new MobileError(409, 'E_CONFLICT', reason);
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const capabilities = Object.freeze({
  version: 1, createReceipt: true, changedFilesOnly: true, modelDispatch: true,
  workspaceChanges: true, pinnedPairing: true, eventCursor: true,
});
type Create = z.infer<typeof createBody>;
type Dependencies = Pick<KernelRuntimeBag, 'registry' | 'kernelDb' | 'pluginManager'> & {
  sm: SessionManager;
  pluginId: string;
};

function engine(info: HarnessInfo) {
  const { id, kind, driverId, displayName, version, health, defaultModelId } = info;
  const { permissionModes, interactiveApproval, reasoningEfforts } = info.capabilities;
  const canCreate = ['ready', 'degraded'].includes(health) && permissionModes.includes('manual');
  return {
    id, kind, driverId, displayName: scrubText(displayName), version, health, defaultModelId,
    capabilities: { permissionModes, interactiveApproval, reasoningEfforts },
    models: info.models.slice(0, 100).map(({ id, displayName, isDefault, supportedEfforts }) =>
      ({ id, displayName, isDefault, supportedEfforts })),
    canCreate, modelDispatchAllowed: canCreate && kind !== 'agy' && driverId !== 'agy',
  };
}

export function mobileApproval(approval: ApprovalRequest) {
  const { id, sessionId, kind, status, toolName, toolKind, riskLevel, createdAt, resolvedAt,
    resolvedBy, decision, supportedDecisions } = approval;
  const input = approval.input && typeof approval.input === 'object'
    ? approval.input as Record<string, unknown> : {};
  const head = { id, sessionId, kind, status, toolName, toolKind, riskLevel, createdAt, resolvedAt, decision,
    resolvedBy: resolvedBy === 'desktop' || resolvedBy === 'mobile' || resolvedBy === 'auto' ? resolvedBy : null };
  if (approval.secretSpec || approval.questionSpec || kind === 'secret_request' || kind === 'user_question') {
    return { ...head, input: {}, supportedDecisions: [] as string[],
      summary: approval.secretSpec || kind === 'secret_request' ? '需要在桌面端安全输入' : '请在桌面端回答问题' };
  }
  let incomplete = false;
  const field = (value: unknown, allowList = false) => {
    if (value == null) return undefined;
    if (typeof value === 'string' && value.length <= 8192) return value;
    if (allowList && Array.isArray(value) && value.length <= 120 &&
        value.every((entry) => typeof entry === 'string' && entry.length <= 8192)) return value as string[];
    incomplete = true;
    return undefined;
  };
  const command = field(input.command ?? input.parsedCmd, true);
  if (toolKind === 'shell' && !(Array.isArray(command) ? command.some((part) => part.trim()) : command?.trim())) {
    incomplete = true;
  }
  const changes = Array.isArray(input.changes) ? input.changes.slice(0, 60)
    .map((change) => change && typeof change === 'object' ? (change as Record<string, unknown>).path : undefined)
    .filter((name): name is string => typeof name === 'string' && name.length <= 8192).map((path) => ({ path })) : undefined;
  if (Array.isArray(input.changes) && changes?.length !== input.changes.length) incomplete = true;
  const fields = { command, cwd: field(input.cwd), workdir: field(input.workdir), path: field(input.path),
    paths: field(input.paths, true), filePath: field(input.filePath), file_path: field(input.file_path), changes };
  const visible = safePayload(fields, 8_192);
  const summary = scrubText(approval.summary.slice(0, 4096)).slice(0, 2048);
  // A phone must not approve a different command than the one it can review.
  // Recompute the same gate at resolution; hiding a button alone is not consent.
  const limited = incomplete || summary !== approval.summary || JSON.stringify(fields) !== JSON.stringify(visible);
  const actions = (supportedDecisions ?? ['allow_once', 'deny']).filter((choice) =>
    choice === 'deny' || (!limited && (choice === 'allow_once' || choice === 'allow_session')));
  return { ...head, input: visible, supportedDecisions: actions,
    summary: limited ? '审批内容已隐藏或截断，请在桌面端核对完整内容。' : summary };
}

// The kernel consumes a device token before this adapter runs. Do not let a
// loopback device token act as local, and do not expose future desktop routes
// (e.g. terminals or native commands) to devices just because they were added.
const actions = new Map<string, string>([
  ['GET /api/v1/harnesses', 'engines'],
  ['GET /api/v1/workspaces', 'workspaces'],
  ['GET /api/v1/sessions', 'sessions'],
  ['POST /api/v1/sessions', 'create'],
  ['GET /api/v1/sessions/:id', 'session'],
  ['GET /api/v1/sessions/:id/task-state', 'ledger'],
  ['GET /api/v1/sessions/:id/events', 'events'],
  ['GET /api/v1/sessions/:id/items', 'plan'],
  ['GET /api/v1/sessions/:id/git', 'status'],
  ['GET /api/v1/sessions/:id/git/file-diff', 'diff'],
  ['GET /api/v1/sessions/:id/file-view', 'file'],
  ['POST /api/v1/sessions/:id/turns', 'send'],
  ['POST /api/v1/sessions/:id/interrupt', 'interrupt'],
  ['GET /api/v1/approvals', 'approvals'],
  ['POST /api/v1/approvals/:id/resolve', 'resolve'],
]);

export function withPairedMobile(
  http: DynamicFastifyRouteRegistrar, deps: Dependencies,
): DynamicFastifyRouteRegistrar {
  const { sm, pluginManager, registry, kernelDb, pluginId } = deps;
  const creating = new Map<string, { fingerprint: string; promise: Promise<Session> }>();

  const create = async (input: Create, key?: string, fingerprint?: string) => {
    const { requestId: _rid, origin, ...spec } = input;
    const ws = await sm.getWorkspaceAsync(input.workspaceId);
    if (!ws) throw forbidden();
    const root = safeDirectory(ws.rootPath);
    const selected = resolveDriverForScope(pluginManager, registry, {
      harnessId: spec.harnessId, workspaceId: ws.id, store: kernelDb,
    });
    if (selected.harnessId !== spec.harnessId) throw forbidden();
    const info = await registry.probeInstance(spec.harnessId, false, selected.providerInstanceId);
    if (!info || info.id !== spec.harnessId || !engine(info).canCreate) {
      throw conflict('所选引擎不可用或不支持手动审批，请在桌面端确认');
    }
    if (origin === 'model' && !engine(info).modelDispatchAllowed) throw forbidden();
    if (spec.model && !info.models.some((entry) => entry.id === spec.model)) throw invalid();
    if (spec.reasoningEffort && !info.capabilities.reasoningEfforts.includes(spec.reasoningEffort)) throw invalid();
    return sm.createSession(
      { ...spec, driverProviderInstanceId: selected.providerInstanceId },
      (candidate) => {
        if (candidate.workspaceId !== ws.id || candidate.harnessId !== spec.harnessId ||
            candidate.permissionMode !== 'manual' || safeDirectory(candidate.cwd) !== root ||
            (origin === 'model' && candidate.harnessKind === 'agy')) throw forbidden();
        if (!key) return;
        // Journal before commit: after a dropped connection or process restart
        // resolve the exact ID, never blindly create another session. The journal
        // contains no prompts, credentials, titles or project paths.
        if (kernelDb.getPluginStorageValue('paired-create-v1', pluginId, key) !== undefined) {
          throw conflict('创建请求正在处理中，请使用同一个请求标识重试');
        }
        kernelDb.setPluginStorageValue('paired-create-v1', pluginId, key, { fingerprint, id: candidate.id });
      },
    );
  };

  const createOrReplay = async (principal: AuthPrincipal, request: FastifyRequest, reply: FastifyReply) => {
    const parsed = createBody.safeParse(request.body);
    if (!parsed.success) throw invalid();
    const input = parsed.data;
    if (!input.requestId) {
      if (input.origin === 'model') throw invalid();
      // Older clients make a single, non-retriable create call.
      return reply.code(201).send({ session: safeSession(await create(input)) });
    }
    const key = digest([principal.ownerInstanceId, principal.principalId, input.requestId]);
    const fingerprint = digest(input);
    const live = creating.get(key);
    const prior = kernelDb.getPluginStorageValue('paired-create-v1', pluginId, key) as
      { id?: string; fingerprint?: string } | undefined;
    if (live || prior) {
      if ((live ?? prior)?.fingerprint !== fingerprint) throw conflict('此请求标识已用于不同的创建参数');
      const session = live ? await live.promise : prior?.id ? await sm.getSessionAsync(prior.id) : null;
      if (!session || session.workspaceId !== input.workspaceId) {
        throw conflict('原会话已删除或上一次创建结果不明，请在桌面端核对');
      }
      return reply.code(200).send({ session: safeSession(session), requestId: input.requestId, deduplicated: true });
    }
    const promise = create(input, key, fingerprint);
    creating.set(key, { promise, fingerprint });
    try {
      const session = await promise;
      return reply.code(201).send({ session: safeSession(session), requestId: input.requestId, deduplicated: false });
    } finally {
      creating.delete(key);
    }
  };

  async function review(action: 'status' | 'diff' | 'file', request: FastifyRequest, session: Session) {
    const query = gitQuery.safeParse(request.query);
    if (!query.success) throw invalid();
    const { instanceId, path: file, staged } = query.data;
    if (action !== 'status' && !file) throw invalid();
    const cwd = await approvedCwd(sm, pluginManager, session);
    const scope = { workspaceId: session.workspaceId, sessionId: session.id };
    const { provider } = resolveGitWorkspaceProvider(pluginManager, scope);
    if (instanceId && instanceId !== provider.instanceId) throw forbidden();
    const service = pluginManager.host.getServiceByInstance<GitService>(provider.instanceId, 'git');
    if (!service?.reviewPairedChanges) {
      throw conflict('当前 Git 提供方未提供移动端安全预览，请在桌面端查看');
    }
    const read = async (name: string) => {
      const { peer, legacy } = resolveWorkspaceFilesService(pluginManager, scope);
      if (peer) return unwrapPeerServiceResult(await peer.read({ workspaceId: scope.workspaceId, cwd, path: name }));
      if (legacy?.read) return await legacy.read(cwd, name);
      throw conflict('桌面端未启用文件读取服务');
    };
    const result = await service.reviewPairedChanges(cwd, action === 'status' ? { kind: action } :
      { kind: action, path: file!, staged: staged === 'true' || staged === '1', read });
    if ('issue' in result) {
      switch (result.issue) {
        case 'scope': case 'changed': throw new MobileError(403, 'E_MOBILE_FILE', '仅可预览当前工作区中有改动的非敏感文件');
        case 'large': throw new MobileError(413, 'E_MOBILE_LIMIT', '改动过大，请在桌面端查看完整内容');
        case 'binary': throw new MobileError(415, 'E_MOBILE_BINARY', '此文件不是文本文件，请在桌面端查看');
        case 'busy': throw conflict('文件已变化，请刷新修改列表后重试');
        default: throw conflict('桌面端无法读取工作区改动，请稍后重试');
      }
    }
    return { ...result, instanceId: provider.instanceId };
  }

  async function mobile(
    action: string, principal: AuthPrincipal, request: FastifyRequest, reply: FastifyReply, id: string,
  ) {
    if (!principal.ownerInstanceId || !principal.principalId) throw forbidden();
    const q = (request.query ?? {}) as Record<string, unknown>;
    switch (action) {
      case 'engines': {
        // Never accept a mobile force-refresh. Local native config and paths
        // are unnecessary for engine discovery.
        const harnesses = (await registry.probeAll(false)).map(engine);
        return { harnesses, mobileCapabilities: capabilities };
      }
      case 'workspaces': {
        const workspaces = (await sm.listWorkspacesAsync()).map(({ id, name, rootPath, isGitRepo, gitBranch }) =>
          ({ id, name, rootPath, isGitRepo, gitBranch }));
        return { workspaces };
      }
      case 'sessions': {
        const [available, sessions] = await Promise.all([
          sm.listWorkspacesAsync(),
          sm.listSessionsAsync({
            includeArchived: q.includeArchived === '1' || q.includeArchived === 'true',
            workspaceId: typeof q.workspaceId === 'string' ? q.workspaceId : undefined,
            harnessId: typeof q.harnessId === 'string' ? q.harnessId : undefined,
          }),
        ]);
        const allowed = new Set(available.map((ws) => ws.id));
        return { sessions: sessions.filter((s) => allowed.has(s.workspaceId)).map(safeSession) };
      }
      case 'create': return createOrReplay(principal, request, reply);
      case 'approvals': {
        const approvals = sm.listPendingApprovals(typeof q.sessionId === 'string' ? q.sessionId : undefined);
        const allowed = new Set((await sm.listWorkspacesAsync()).map((workspace) => workspace.id));
        const visible = new Set<string>();
        await Promise.all([...new Set(approvals.map((item) => item.sessionId))].map(async (sessionId) => {
          const session = await sm.getSessionAsync(sessionId);
          if (session && allowed.has(session.workspaceId)) visible.add(sessionId);
        }));
        return { approvals: approvals.filter((item) => visible.has(item.sessionId)).map(mobileApproval) };
      }
      case 'resolve': {
        // Only a person in the mobile approval screen can make this decision;
        // provider-specific questions and secret entry stay on the desktop.
        const body = approvalBody.safeParse(request.body);
        if (!body.success) throw invalid();
        const pending = sm.getRequestBroker(undefined, id).get(id)?.approval as ApprovalRequest | undefined;
        if (!pending || pending.id !== id) throw forbidden();
        const session = await sm.getSessionAsync(pending.sessionId);
        if (!session || !await sm.getWorkspaceAsync(session.workspaceId)) throw forbidden();
        const current = mobileApproval(pending);
        if (pending.status !== 'pending') {
          return reply.code(409).send({
            code: 'E_ALREADY_RESOLVED', error: '已在其他设备处理', resolvedBy: current.resolvedBy, approval: current,
          });
        }
        if (!current.supportedDecisions.includes(body.data.decision)) throw forbidden();
        const result = await sm.resolveRuntimeRequest(id, { ...body.data, resolvedBy: 'mobile' }, 'mobile');
        const approval = mobileApproval(result.approval);
        if (result.conflict) {
          return reply.code(409).send({ code: 'E_ALREADY_RESOLVED', error: '已在其他设备处理', resolvedBy: approval.resolvedBy, approval });
        }
        return { approval };
      }
    }
    if (!id) throw invalid();
    const session = await sm.getSessionAsync(id);
    const workspace = session && await sm.getWorkspaceAsync(session.workspaceId);
    if (!session || !workspace || workspace.id !== session.workspaceId) {
      throw new MobileError(404, 'E_NOT_FOUND', '找不到会话或所属工作区');
    }
    switch (action) {
      case 'session': case 'ledger': {
        const ledger = await readSessionLedger(pluginManager, id);
        const cwd = ledger?.touchedFiles?.length
          ? await approvedCwd(sm, pluginManager, session, workspace).catch(() => undefined) : undefined;
        const taskState = ledger && safePayload({
          sessionId: id, objective: ledger.objective, steps: ledger.steps, blockers: ledger.blockers,
          decisions: ledger.decisions, touchedFiles: recordedPaths(cwd, ledger.touchedFiles ?? [], 48),
          verifications: ledger.verifications, rollingSummary: ledger.rollingSummary,
          summarizedUpToSeq: ledger.summarizedUpToSeq, updatedAt: ledger.updatedAt, version: ledger.version,
        });
        if (action === 'ledger') return { taskState };
        return { session: safeSession(session), pendingApprovals: sm.listPendingApprovals(id).map(mobileApproval), taskState };
      }
      case 'events': {
        const cursor = Number(q.afterSeq ?? 0);
        if (!Number.isSafeInteger(cursor) || cursor < 0) throw invalid();
        const page = await sm.getSessionEventsPageAsync(id, cursor);
        const cwd = page.events.slice(0, 100).some((e) => e.type === 'tool.call.started' && e.payload.toolKind === 'file_edit')
          ? await approvedCwd(sm, pluginManager, session, workspace).catch(() => undefined) : undefined;
        const events: ReturnType<typeof safeEvent>[] = [];
        let size = 0;
        let lastSeq = cursor;
        for (const raw of page.events) {
          if (raw.sessionId !== id || raw.seq <= lastSeq) throw conflict('会话事件流已变化，请刷新');
          const row = safeEvent(raw, cwd);
          const bytes = Buffer.byteLength(JSON.stringify(row), 'utf8');
          if (events.length && (size + bytes > 384 * 1024 || events.length >= 100)) break;
          events.push(row);
          lastSeq = row.seq;
          size += bytes;
        }
        return { events, lastSeq, hasMore: page.hasMore || events.length < page.events.length,
          ...(page.stream ? { stream: page.stream } : {}) };
      }
      case 'plan': {
        if (typeof q.turnId !== 'string' || !q.turnId || q.turnId.length > 256) throw invalid();
        const items = await sm.getSessionTurnItemsAsync(id, {
          turnId: q.turnId, limit: 200, blockTypes: ['ext:codex.plan'],
        });
        return { items: items.filter((row) => row.sessionId === id && row.turnId === q.turnId && row.blockType === 'ext:codex.plan')
          .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 1)
          .map(({ sessionId, turnId, blockType, updatedAt, textBody, payload }) => ({
            sessionId, turnId, blockType, updatedAt, textBody: scrubText(textBody).slice(0, 8000),
            payload: safePayload({ steps: payload?.steps }),
          })) };
      }
      case 'status': case 'diff': case 'file': return review(action, request, session);
      case 'send': {
        const parsed = turnBody.safeParse(request.body);
        if (!parsed.success) throw invalid();
        const body = parsed.data;
        const isModel = body.origin === 'model';
        await approvedCwd(sm, pluginManager, session);
        if (body.harnessId && body.harnessId !== session.harnessId) throw conflict('当前会话的引擎已切换，请刷新后重试');
        if (isModel && (session.permissionMode !== 'manual' || session.harnessKind === 'agy')) throw forbidden();
        const result = await sm.sendTurn(id, body.text, undefined, {
          requestId: body.requestId, pairedOrigin: body.origin,
          harnessId: session.harnessId, requireCurrentHarness: true,
          driverProviderInstanceId: session.driverProviderInstanceId ?? undefined,
          literalText: true,
          // Never confer human AGY provenance on a delegation from a model.
          ...(!isModel ? {
            dispatchProvenance: mintAgyDispatchProvenance('human_direct', 'mobile', 'POST /api/v1/sessions/:id/turns'),
          } : {}),
        });
        return reply.code(202).send({ ...result, sessionId: id, requestId: result.requestId ?? body.requestId });
      }
      case 'interrupt': {
        if (!z.object({}).strict().safeParse(request.body ?? {}).success) throw invalid();
        await sm.interruptSession(id);
        return { interrupted: true };
      }
      default: throw forbidden();
    }
  }

  return {
    registerRoute(method, pattern, handler, opts) {
      const action = actions.get(method.toUpperCase() + ' ' + pattern);
      if (!action || opts?.auth === 'local') return http.registerRoute(method, pattern, handler, { auth: 'local' });
      return http.registerRoute(method, pattern, async (req, reply, params) => {
        const principal = getRequestPrincipal(req);
        if (principal?.kind === 'local') return handler(req, reply, params);
        reply.header('cache-control', 'no-store');
        if (principal?.kind !== 'device') return reply.code(403).send({ error: '请重新配对' });
        try {
          return await mobile(action, principal, req, reply, params.id ?? '');
        } catch (err) {
          if (err instanceof MobileError) return reply.code(err.status).send({ code: err.code, error: err.message });
          const mapped = httpStatusForPluginError(err, 409);
          const status = mapped.status === 404 ? 404 : mapped.status === 403 ? 403 : 409;
          // No native exception text, stack traces, paths or provider diagnostics on the wire.
          return reply.code(status).send({ code: mapped.code, error: status === 403 ? '请在桌面端确认权限' :
            status === 404 ? '桌面端找不到该会话或请求' : '请求未获确认，请检查会话、引擎和审批状态后刷新' });
        }
      }, { auth: 'authenticated' });
    },
  };
}
