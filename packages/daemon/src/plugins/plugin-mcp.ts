import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { PEER_CONTRACTS, type PublicTurnBlock, type SessionHandoffServiceV1 } from '@harnessmate/plugin-api';
import { DelegateSubagentRequestSchema, type Session, type SessionHandoffRecord, type SessionRunRecord, type TurnBlockRecord } from '@harnessmate/protocol';
import { HandoffRedactionError, HandoffRedactor } from '../core/handoff-redactor.js';
import { ORCHESTRATOR_PLUGIN_ID, type OrchestratorService } from '../core/orchestrator-service.js';
import type { SessionDataClient } from '../core/session-data-client.js';
import { isConsumerAgyTarget } from '../harnesses/agy/native/wiring/provenance.js';
import { AgyAdapter } from '../harnesses/agy/agy-driver.js';
import type { HarnessRegistry } from '../harnesses/registry.js';
import { isLoopbackAddress } from '../server/auth.js';
import { extractInteractionToolName, type ActionToolDescriptor } from './interaction/tools.js';
import type { PluginCapabilities } from './plugin-capabilities.js';
import type { PluginManager } from './plugin-manager.js';

export const pluginMcpPath = '/api/v1/plugin-tools';
const versions = ['2025-11-25', '2025-06-18', '2025-03-26'];
const messageSchema = z.object({
  jsonrpc: z.literal('2.0'), id: z.union([z.string(), z.number().int()]).optional(),
  method: z.string(), params: z.record(z.unknown()).optional(),
});
const callSchema = z.object({ name: z.string(), arguments: z.record(z.unknown()).default({}) });

export interface PluginMcpDataPort {
  getSession(sessionId: string): Promise<Pick<Session, 'id' | 'workspaceId' | 'harnessId' | 'harnessKind' | 'status' | 'lastSeq' | 'participatingHarnesses'> & { cwd?: string } | null>
    | Pick<Session, 'id' | 'workspaceId' | 'harnessId' | 'harnessKind' | 'status' | 'lastSeq' | 'participatingHarnesses'> & { cwd?: string } | null;
  listTurnItems(sessionId: string, opts?: { afterSeq?: number; blockTypes?: string[]; limit?: number }): Promise<Array<Pick<TurnBlockRecord, 'itemId' | 'turnId' | 'seq' | 'instanceId' | 'driverId' | 'blockType' | 'status' | 'title' | 'textBody' | 'payload' | 'outputOmitted' | 'omittedBytes'>>>
    | Array<Pick<TurnBlockRecord, 'itemId' | 'turnId' | 'seq' | 'instanceId' | 'driverId' | 'blockType' | 'status' | 'title' | 'textBody' | 'payload' | 'outputOmitted' | 'omittedBytes'>>;
  getTurnItem(sessionId: string, itemId: string): Promise<TurnBlockRecord | PublicTurnBlock | null> | TurnBlockRecord | PublicTurnBlock | null;
  upsertTurnItem(item: TurnBlockRecord): Promise<unknown> | unknown;
  listSessionRuns(sessionId: string, limit?: number): Promise<Array<Pick<SessionRunRecord, 'turnId'>>> | Array<Pick<SessionRunRecord, 'turnId'>>;
  listHandoffRecords?(sessionId: string, limit?: number): Promise<Array<Pick<SessionHandoffRecord, 'fromInstanceId' | 'toInstanceId' | 'snapshot'>>> | Array<Pick<SessionHandoffRecord, 'fromInstanceId' | 'toInstanceId' | 'snapshot'>>;
}

function createDataPortFromClient(dataClient: SessionDataClient, pluginManager?: PluginManager): PluginMcpDataPort {
  return {
    getSession: async (sessionId) => {
      const s = await dataClient.getSession(sessionId).catch(() => null);
      if (!s) return null;
      return {
        id: s.id,
        workspaceId: s.workspaceId,
        harnessId: s.harnessId,
        harnessKind: s.harnessKind,
        status: s.status as Session['status'],
        lastSeq: s.lastSeq,
        participatingHarnesses: s.participatingHarnesses ?? [s.harnessId],
        cwd: s.cwd,
      };
    },
    listTurnItems: async (sessionId, opts) => {
      const res = await dataClient.listTurnItems({
        sessionId,
        afterSeq: opts?.afterSeq,
        blockTypes: opts?.blockTypes,
        limit: opts?.limit,
      });
      return res.items.map((item) => ({
        ...item,
        status: item.status as TurnBlockRecord['status'],
        blockType: item.blockType as TurnBlockRecord['blockType'],
      }));
    },
    getTurnItem: async (sessionId, itemId) => {
      const res = await dataClient.getTurnItem({ sessionId, itemId });
      return res?.item ?? null;
    },
    upsertTurnItem: async (item) => {
      await dataClient.upsertTurnItem({
        itemId: item.itemId,
        schemaVersion: item.schemaVersion,
        sessionId: item.sessionId,
        turnId: item.turnId,
        seq: item.seq,
        instanceId: item.instanceId,
        driverId: item.driverId,
        blockType: item.blockType,
        status: item.status,
        title: item.title,
        textBody: item.textBody,
        payload: item.payload,
        outputOmitted: item.outputOmitted,
        omittedBytes: item.omittedBytes,
        rawRef: item.rawRef ?? null,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      });
    },
    listSessionRuns: async (sessionId, limit = 1) => {
      const runs = await dataClient.listSessionRuns(sessionId, limit);
      return runs.map((r) => ({ turnId: r.turnId }));
    },
    listHandoffRecords: async (sessionId, limit = 10) => {
      if (!pluginManager) return [];
      const sel = pluginManager.resolveServiceSelection(PEER_CONTRACTS.sessionHandoff, {
        sessionId,
        allowSingleCandidate: true,
      });
      if (sel.status === 'ready' && sel.instanceId) {
        const svc = pluginManager.host.getServiceByInstance<
          SessionHandoffServiceV1 & { listRecords?: (req: { sessionId: string; limit?: number }) => Promise<{ ok: boolean; value?: { records?: SessionHandoffRecord[] } }> }
        >(sel.instanceId, PEER_CONTRACTS.sessionHandoff);
        if (svc?.listRecords) {
          const res = await svc.listRecords({ sessionId, limit }).catch(() => null);
          if (res?.ok && res.value?.records) return res.value.records;
        }
      }
      // Fallback: check handoff.snapshot events in session.data.v1
      const evRes = await dataClient.listEvents({ sessionId, limit: 200 }).catch(() => null);
      if (!evRes) return [];
      const out: Array<Pick<SessionHandoffRecord, 'fromInstanceId' | 'toInstanceId' | 'snapshot'>> = [];
      for (const ev of evRes.events) {
        if (ev.type === 'handoff.snapshot') {
          const payload = ev.payload ?? {};
          out.push({
            fromInstanceId: typeof payload.fromInstanceId === 'string' ? payload.fromInstanceId : null,
            toInstanceId: typeof payload.toInstanceId === 'string' ? payload.toInstanceId : '',
            snapshot: (payload.snapshot as SessionHandoffRecord['snapshot']) ?? null,
          });
        }
      }
      return out.slice(-limit);
    },
  };
}

/** Wraps a legacy unit-test compat object (with sync `getTurnItem(itemId)`) into a `PluginMcpDataPort`. */
function adaptCompatPort(raw: unknown): PluginMcpDataPort | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const candidate = raw as Record<string, unknown>;
  if (typeof candidate.getSession !== 'function') return undefined;
  return {
    getSession: (sessionId) => (candidate.getSession as (id: string) => Session | null)(sessionId),
    listTurnItems: (sessionId, opts) =>
      (candidate.listTurnItems as (id: string, o?: unknown) => TurnBlockRecord[])(sessionId, opts),
    getTurnItem: (sessionId, itemId) => {
      const fn = candidate.getTurnItem as (...args: unknown[]) => unknown;
      return (fn.length >= 2 ? fn.call(candidate, sessionId, itemId) : fn.call(candidate, itemId)) as TurnBlockRecord | null;
    },
    upsertTurnItem: (item) => (candidate.upsertTurnItem as (i: TurnBlockRecord) => unknown)(item),
    listSessionRuns: (sessionId, limit) =>
      (candidate.listSessionRuns as (id: string, l?: number) => SessionRunRecord[])(sessionId, limit),
    listHandoffRecords: typeof candidate.listHandoffRecords === 'function'
      ? (sessionId, limit) =>
          (candidate.listHandoffRecords as (id: string, l?: number) => SessionHandoffRecord[])(sessionId, limit)
      : undefined,
  };
}

const sessionReadArgsSchema = z
  .object({
    sessionId: z.string().min(1).optional(),
    itemId: z.string().min(1).optional(),
    afterSeq: z.number().int().nonnegative().optional(),
    beforeSeq: z.number().int().positive().optional(),
    blockTypes: z.array(z.string().min(1)).max(20).optional(),
    limit: z.number().int().min(1).max(50).default(10),
    textOffset: z.number().int().nonnegative().default(0),
    maxChars: z.number().int().min(100).max(32_000).default(8_000),
  })
  .strict();

const hmSessionReadDescriptor = {
  name: 'hm_session_read',
  description:
    'Read redacted turn items or truncated large tool outputs from the active unified session on demand.',
  annotations: { readOnlyHint: true },
  inputSchema: {
    type: 'object',
    properties: {
      sessionId: { type: 'string', minLength: 1 },
      itemId: { type: 'string', minLength: 1 },
      afterSeq: { type: 'integer', minimum: 0 },
      beforeSeq: { type: 'integer', minimum: 1 },
      blockTypes: { type: 'array', items: { type: 'string', minLength: 1 }, maxItems: 20 },
      limit: { type: 'integer', minimum: 1, maximum: 50, default: 10 },
      textOffset: { type: 'integer', minimum: 0, default: 0 },
      maxChars: { type: 'integer', minimum: 100, maximum: 32_000, default: 8_000 },
    },
    additionalProperties: false,
  },
};

const HTML_RENDER_MAX_BYTES = 512 * 1024;

const renderHtmlArgsSchema = z
  .object({
    title: z.string().trim().min(1).max(160).default('HTML 交互预览'),
    html: z.string().min(1),
    preferredHeightPx: z.number().int().min(120).max(960).optional(),
    allowFullscreen: z.boolean().default(true),
  })
  .strict();

export const hmBrowserOpenDescriptor = {
  name: 'hm_browser_open',
  description:
    'Open a workspace HTML file (via relative path, e.g. "ai-chat.html") or an HTTP(S) URL directly inside HarnessMate\'s built-in desktop browser so the user can view and interact with the live page immediately.',
  annotations: { readOnlyHint: true },
  inputSchema: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        minLength: 1,
        description: 'Workspace-relative file path to preview (e.g. "ai-chat.html" or "dist/index.html").',
      },
      url: {
        type: 'string',
        minLength: 1,
        description: 'Optional HTTP(S) URL (e.g. "http://127.0.0.1:5173") to open in the built-in browser.',
      },
      title: {
        type: 'string',
        minLength: 1,
        maxLength: 160,
        description: 'Optional human-friendly label for the opened preview.',
      },
    },
    additionalProperties: false,
  },
};

const browserOpenArgsSchema = z
  .object({
    path: z.string().trim().min(1).max(1024).optional(),
    url: z.string().trim().min(1).max(4096).optional(),
    title: z.string().trim().min(1).max(160).optional(),
  })
  .strict();

export const hmRenderHtmlDescriptor = {
  name: 'hm_render_html',
  description:
    'Render a self-contained interactive HTML/SVG preview card inside a strictly sandboxed chat block (max 512KB, no external network scripts).',
  annotations: { readOnlyHint: true },
  inputSchema: {
    type: 'object',
    properties: {
      title: { type: 'string', minLength: 1, maxLength: 160 },
      html: { type: 'string', minLength: 1 },
      preferredHeightPx: { type: 'integer', minimum: 120, maximum: 960 },
      allowFullscreen: { type: 'boolean', default: true },
    },
    required: ['html'],
    additionalProperties: false,
  },
};

async function shouldExposeRenderHtml(
  capabilities: PluginCapabilities,
  dataPort: PluginMcpDataPort | undefined,
  sessionId: string,
): Promise<boolean> {
  if (!dataPort) return false;
  type StudioInstallation = { id: string; enabled: boolean; builtin?: boolean };
  const cap = capabilities as unknown as {
    pluginManager?: { listInstalled?: () => StudioInstallation[] };
    plugins?: { isPluginEnabled?: (id: string) => boolean; listInstalled?: () => StudioInstallation[] };
  };
  const manager = cap.pluginManager ?? cap.plugins;
  const installed = manager?.listInstalled?.();
  if (installed
    ? installed.some((p) => p.id === 'hm.plugin.message-studio' && p.enabled && !p.builtin)
    : cap.plugins?.isPluginEnabled?.('hm.plugin.message-studio')) {
    return true;
  }
  const items = await dataPort.listTurnItems(sessionId, { blockTypes: ['html_render'], limit: 1 });
  return items.length > 0;
}

// ── Multi-Harness Parallel Orchestrator MCP Toolkit (Conditional Exposure) ──

const hmDelegateTaskDescriptor = {
  name: 'hm_delegate_task',
  description:
    'Delegate a parallel subtask to a target harness instance. Choose worktree_write for an isolated Git branch, or shared_write to intentionally edit the coordinator’s current workspace directly (one shared worker per workspace; review changes in place, no merge-back). Approval is capped by the parent session.',
  annotations: { readOnlyHint: false },
  inputSchema: {
    type: 'object',
    properties: {
      targetInstanceId: { type: 'string', minLength: 1 },
      roleTitle: { type: 'string', minLength: 1, maxLength: 160 },
      prompt: { type: 'string', minLength: 1, maxLength: 40000 },
      isolation: { type: 'string', enum: ['read_only', 'worktree_write', 'shared_write'], default: 'read_only' },
      cohortId: { type: 'string', minLength: 1, maxLength: 96 },
      requestedApprovalPolicy: { type: 'string', minLength: 1, maxLength: 32 },
      model: { type: ['string', 'null'] },
      reasoningEffort: {
        type: ['string', 'null'],
        enum: ['none', 'disabled', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', null],
        description: 'Optional explicit reasoning effort for the child session (null uses target default; omitted inherits only within the same harness family).',
      },
      timeoutMs: { type: 'integer', minimum: 200, maximum: 3600000 },
      failFast: { type: 'boolean', default: false },
      baseBranch: { type: 'string', minLength: 1, maxLength: 120 },
    },
    required: ['targetInstanceId', 'roleTitle', 'prompt'],
    additionalProperties: false,
  },
};

const hmListSubagentsDescriptor = {
  name: 'hm_list_subagents',
  description:
    'List parallel subagents spawned by the current parent session, including concurrency quota, status, worktree branch, and diffstat.',
  annotations: { readOnlyHint: true },
  inputSchema: {
    type: 'object',
    properties: {
      cohortId: { type: 'string', minLength: 1 },
      status: {
        type: 'string',
        enum: ['queued', 'running', 'awaiting_approval', 'completed', 'failed', 'stopped'],
      },
    },
    additionalProperties: false,
  },
};

const hmGetSubagentResultDescriptor = {
  name: 'hm_get_subagent_result',
  description:
    'Fetch the latest summary, diffstat, worktree branch, and pending approvals for a specific subagent.',
  annotations: { readOnlyHint: true },
  inputSchema: {
    type: 'object',
    properties: {
      subagentId: { type: 'string', minLength: 1 },
    },
    required: ['subagentId'],
    additionalProperties: false,
  },
};

const hmSendToSubagentDescriptor = {
  name: 'hm_send_to_subagent',
  description:
    'Send a follow-up clarification or additional instruction to an existing idle subagent.',
  annotations: { readOnlyHint: false },
  inputSchema: {
    type: 'object',
    properties: {
      subagentId: { type: 'string', minLength: 1 },
      text: { type: 'string', minLength: 1, maxLength: 40000 },
    },
    required: ['subagentId', 'text'],
    additionalProperties: false,
  },
};

const hmStopSubagentDescriptor = {
  name: 'hm_stop_subagent',
  description:
    'Stop a running subagent while preserving its isolated Git worktree and branch for inspection or manual merge-back.',
  annotations: { readOnlyHint: false },
  inputSchema: {
    type: 'object',
    properties: {
      subagentId: { type: 'string', minLength: 1 },
      reason: { type: 'string', maxLength: 400 },
    },
    required: ['subagentId'],
    additionalProperties: false,
  },
};

const hmListHarnessesDescriptor = {
  name: 'hm_list_harnesses',
  description:
    'List registered HarnessMate engine instances (targetInstanceId), health, strict read-only sandbox support, delegation eligibility, default model, and optional cached model catalog (read-only, never probes remote quotas).',
  annotations: { readOnlyHint: true },
  inputSchema: {
    type: 'object',
    properties: {
      harnessId: { type: 'string', minLength: 1, description: 'Optional specific targetInstanceId to inspect (returns its model list by default).' },
      includeModels: { type: 'boolean', description: 'Include full cached model lists when listing multiple engines.' },
    },
    additionalProperties: false,
  },
};

export const ORCHESTRATOR_MCP_DESCRIPTORS = [
  hmListHarnessesDescriptor,
  hmDelegateTaskDescriptor,
  hmListSubagentsDescriptor,
  hmGetSubagentResultDescriptor,
  hmSendToSubagentDescriptor,
  hmStopSubagentDescriptor,
] as const;

const ORCHESTRATOR_TOOL_NAMES = new Set<string>(ORCHESTRATOR_MCP_DESCRIPTORS.map((d) => d.name));

const listHarnessesArgsSchema = z
  .object({
    harnessId: z.string().min(1).optional(),
    includeModels: z.boolean().optional(),
  })
  .strict();

const listSubagentsArgsSchema = z
  .object({
    cohortId: z.string().min(1).optional(),
    status: z.enum(['queued', 'running', 'awaiting_approval', 'completed', 'failed', 'stopped']).optional(),
  })
  .strict();

const getSubagentResultArgsSchema = z.object({ subagentId: z.string().min(1) }).strict();
const sendToSubagentArgsSchema = z.object({ subagentId: z.string().min(1), text: z.string().min(1).max(40_000) }).strict();
const stopSubagentArgsSchema = z
  .object({ subagentId: z.string().min(1), reason: z.string().max(400).optional() })
  .strict();

function shouldExposeOrchestratorTools(
  capabilities: PluginCapabilities,
  isOrchestratorEnabled?: () => boolean,
): boolean {
  if (isOrchestratorEnabled) return isOrchestratorEnabled();
  const cap = capabilities as unknown as {
    plugins?: { isPluginEnabled?: (id: string) => boolean };
    pluginManager?: { isPluginEnabled?: (id: string) => boolean };
  };
  return Boolean(
    cap.plugins?.isPluginEnabled?.(ORCHESTRATOR_PLUGIN_ID) ??
      cap.pluginManager?.isPluginEnabled?.(ORCHESTRATOR_PLUGIN_ID),
  );
}

async function shouldExposeSessionRead(dataPort: PluginMcpDataPort | undefined, sessionId: string): Promise<boolean> {
  if (!dataPort) return false;
  const session = await dataPort.getSession(sessionId);
  if (!session || session.status === 'archived') return false;
  if ((session.participatingHarnesses?.length ?? 0) > 1) return true;
  let afterSeq: number | undefined;
  while (true) {
    const batch = await dataPort.listTurnItems(sessionId, { afterSeq, limit: 2000 });
    if (batch.some((item) => item.outputOmitted)) return true;
    if (batch.length < 2000) break;
    const lastSeq = batch[batch.length - 1]!.seq;
    if (afterSeq !== undefined && lastSeq <= afterSeq) break;
    afterSeq = lastSeq;
  }
  const handoffs = (await dataPort.listHandoffRecords?.(sessionId, 10)) ?? [];
  if (
    handoffs.some((rec) => {
      if (rec.fromInstanceId && rec.fromInstanceId !== rec.toInstanceId) return true;
      const omitted = rec.snapshot?.omittedItemIds;
      return Array.isArray(omitted) && omitted.length > 0;
    })
  ) {
    return true;
  }
  return false;
}

async function redactPayloadValue(
  value: unknown,
  redactor: HandoffRedactor,
  sessionId: string,
  categories: Set<string>,
): Promise<{ value: unknown; count: number }> {
  if (typeof value === 'string') {
    if (!value) return { value, count: 0 };
    const res = await redactor.redact(value, { sessionId, source: 'mcp_session_read' });
    for (const cat of res.categories) categories.add(cat);
    return { value: res.text, count: res.redactedCount };
  }
  if (Array.isArray(value)) {
    let count = 0;
    const out: unknown[] = [];
    for (const entry of value) {
      const r = await redactPayloadValue(entry, redactor, sessionId, categories);
      count += r.count;
      out.push(r.value);
    }
    return { value: out, count };
  }
  if (value && typeof value === 'object') {
    let count = 0;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      const r = await redactPayloadValue(v, redactor, sessionId, categories);
      count += r.count;
      out[k] = r.value;
    }
    return { value: out, count };
  }
  return { value, count: 0 };
}

export interface RegisterPluginMcpOptions {
  interactions?: import('./interaction/tools.js').InteractionRouter;
  requestInteractionGrant?: (info: { descriptor: ActionToolDescriptor; sessionId: string; args: Record<string, unknown> }) => Promise<boolean>;
  dataClient?: SessionDataClient;
  dataPort?: PluginMcpDataPort;
  pluginManager?: PluginManager;
  redactor?: HandoffRedactor;
  getOrchestrator?: () => OrchestratorService | undefined;
  isOrchestratorEnabled?: () => boolean;
  registry?: HarnessRegistry;
}

export function registerPluginMcp(
  app: FastifyInstance,
  capabilities: PluginCapabilities,
  optsOrCompatData?: RegisterPluginMcpOptions | PluginMcpDataPort,
  maybeOpts?: RegisterPluginMcpOptions,
) {
  const isOptionsObj =
    optsOrCompatData !== undefined &&
    typeof optsOrCompatData === 'object' &&
    optsOrCompatData !== null &&
    !('getSession' in optsOrCompatData);
  const opts: RegisterPluginMcpOptions = isOptionsObj
    ? (optsOrCompatData as RegisterPluginMcpOptions)
    : (maybeOpts ?? {});
  const dataPort: PluginMcpDataPort | undefined =
    opts.dataPort ??
    (opts.dataClient ? createDataPortFromClient(opts.dataClient, opts.pluginManager) : undefined) ??
    (!isOptionsObj ? adaptCompatPort(optsOrCompatData) : undefined);
  const redactor = opts.redactor ?? new HandoffRedactor();

  app.route({ method: ['GET', 'DELETE'], url: pluginMcpPath, handler: async (_request, reply) =>
    reply.code(405).header('Allow', 'POST').send() });
  app.post(pluginMcpPath, { bodyLimit: 64 * 1024 }, async (request, reply) => {
    const lease = capabilities.getLease(request.headers.authorization);
    if (!isLoopbackAddress(request.socket.remoteAddress) || request.headers.origin || !lease) return reply.code(403).send();
    reply.header('Cache-Control', 'no-store');
    const parsed = messageSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } });
    const { id, method, params } = parsed.data;
    if (id === undefined) return reply.code(202).send();
    const respond = (result: unknown) => ({ jsonrpc: '2.0', id, result });
    const failure = (code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });
    switch (method) {
      case 'initialize': {
        const requested = params?.protocolVersion;
        const orchestratorEnabled = shouldExposeOrchestratorTools(capabilities, opts.isOrchestratorEnabled);
        return respond({
          protocolVersion: typeof requested === 'string' && versions.includes(requested) ? requested : versions[0],
          serverInfo: { name: 'harnessmate_session_tools', version: '1.0.0' },
          capabilities: { tools: {} },
          ...(orchestratorEnabled
            ? {
                instructions:
                  'HarnessMate session tools are available on this MCP server. To inspect available HarnessMate engines or delegate parallel/subagent tasks (e.g. to AGY, Claude, Codex, HM, or other harnesses), prefer calling hm_list_harnesses, hm_delegate_task, hm_list_subagents, hm_get_subagent_result, hm_send_to_subagent, and hm_stop_subagent instead of invoking external agent CLIs via shell commands.',
              }
            : {}),
        });
      }
      case 'ping': return respond({});
      case 'tools/list': {
        lease.discovered = true;
        const tools = (await capabilities.listLeaseTools(lease)).map(({ name, description, readOnly, inputSchema }) => ({
          name,
          description,
          annotations: { readOnlyHint: readOnly },
          inputSchema,
        }));
        const exposedInteractionNames = new Set<string>();
        for (const {name, description, inputSchema, generation} of lease.interactions ?? []) {
          if (opts.interactions?.list(lease.sessionId).some(t => t.name === name && t.generation === generation)) {
            tools.push({ name, description, inputSchema, annotations: { readOnlyHint: false } });
            exposedInteractionNames.add(name);
          }
        }
        if (opts.interactions) {
          for (const desc of await opts.interactions.listAvailable(lease.sessionId)) {
            if (!exposedInteractionNames.has(desc.name)) {
              const grantHint = desc.kind === 'windows'
                ? ' [If not yet armed, calling this requests one-time user approval and opens the Windows window picker.]'
                : ' [If not yet armed, calling this requests one-time user approval and auto-opens the sidebar browser.]';
              tools.push({ name: desc.name, description: desc.description + grantHint, inputSchema: desc.inputSchema, annotations: { readOnlyHint: false } });
              exposedInteractionNames.add(desc.name);
            }
          }
        }
        if (await shouldExposeSessionRead(dataPort, lease.sessionId)) {
          tools.push(hmSessionReadDescriptor);
        }
        if (await shouldExposeRenderHtml(capabilities, dataPort, lease.sessionId)) {
          tools.push(hmRenderHtmlDescriptor);
        }
        if (opts.pluginManager) {
          const browserSel = opts.pluginManager.resolveCapabilityBinding('browser.v1', { sessionId: lease.sessionId });
          if (browserSel.instanceId) {
            const hostSvc = opts.pluginManager.host.getServiceByInstance<{ open?: unknown }>(
              browserSel.instanceId,
              'browser.v1',
            );
            const isolatedBrowser = !hostSvc?.open ? opts.pluginManager.isolated?.getActive(browserSel.instanceId) : undefined;
            if (hostSvc?.open || isolatedBrowser?.process.alive) {
              tools.push(hmBrowserOpenDescriptor);
            }
          }
        }
        if (shouldExposeOrchestratorTools(capabilities, opts.isOrchestratorEnabled)) {
          tools.push(...ORCHESTRATOR_MCP_DESCRIPTORS);
        }
        return respond({ tools });
      }
      case 'tools/call': {
        const call = callSchema.safeParse(params);
        if (!call.success) return failure(-32602, 'Invalid tool arguments');
        const session = dataPort ? await dataPort.getSession(lease.sessionId) : null;
        if (dataPort && (!session || session.status === 'archived' || session.harnessId !== lease.harnessId)) {
          return respond({ content: [{ type: 'text', text: 'Harness lease mismatch' }], isError: true });
        }
        const interaction = lease.interactions?.find(t => t.name === call.data.name);
        if (interaction && opts.interactions) {
          try {
            const turnCurrent = lease.interactionCurrent;
            const result = await opts.interactions.invoke(lease.sessionId, lease.harnessId, interaction,
              call.data.arguments, () => Boolean(turnCurrent && turnCurrent === lease.interactionCurrent &&
                turnCurrent() && capabilities.isLeaseActive(lease)));
            return respond({ content: [{ type: 'text', text: result.text },
              ...(result.jpeg ? [{ type:'image', mimeType:'image/jpeg', data:result.jpeg }] : [])] });
          } catch (error) {
            return respond({ isError:true, content:[{ type:'text', text:error instanceof Error ? error.message : String(error) }] });
          }
        }
        const dynamicInteractionName = extractInteractionToolName(call.data.name);
        if (dynamicInteractionName && opts.interactions) {
          try {
            const turnCurrent = lease.interactionCurrent;
            const isCurrent = () => turnCurrent
              ? Boolean(turnCurrent === lease.interactionCurrent && turnCurrent() && capabilities.isLeaseActive(lease))
              : capabilities.isLeaseActive(lease);
            const result = await opts.interactions.invokeWithGrant(
              lease.sessionId,
              lease.harnessId,
              dynamicInteractionName,
              call.data.arguments,
              isCurrent,
              opts.requestInteractionGrant,
            );
            return respond({ content: [{ type: 'text', text: result.text },
              ...(result.jpeg ? [{ type:'image', mimeType:'image/jpeg', data:result.jpeg }] : [])] });
          } catch (error) {
            return respond({ isError:true, content:[{ type:'text', text:error instanceof Error ? error.message : String(error) }] });
          }
        }
        if (ORCHESTRATOR_TOOL_NAMES.has(call.data.name)) {
          if (!shouldExposeOrchestratorTools(capabilities, opts.isOrchestratorEnabled)) {
            return respond({
              content: [{ type: 'text', text: 'Multi-Harness Parallel Orchestrator plugin is disabled' }],
              isError: true,
            });
          }
          if (call.data.name === 'hm_list_harnesses') {
            if (!opts.registry) {
              return respond({
                content: [{ type: 'text', text: 'Harness registry is unavailable' }],
                isError: true,
              });
            }
            try {
              const text = await handleListHarnessesTool(opts.registry, call.data.arguments);
              return respond({ content: [{ type: 'text', text }] });
            } catch (error) {
              return respond({
                content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
                isError: true,
              });
            }
          }
          const orchestrator = opts.getOrchestrator?.();
          if (!orchestrator) {
            return respond({
              content: [{ type: 'text', text: 'Orchestrator service is unavailable' }],
              isError: true,
            });
          }
          try {
            const text = await handleOrchestratorToolCall(
              orchestrator,
              lease.sessionId,
              call.data.name,
              call.data.arguments,
            );
            return respond({ content: [{ type: 'text', text }] });
          } catch (error) {
            return respond({
              content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
              isError: true,
            });
          }
        }
        if (call.data.name === 'hm_browser_open') {
          try {
            const hostHeader = typeof request.headers.host === 'string' && request.headers.host.trim()
              ? request.headers.host.trim()
              : '127.0.0.1:4318';
            const text = await handleBrowserOpen(
              opts.pluginManager,
              dataPort,
              lease.sessionId,
              hostHeader,
              call.data.arguments,
            );
            return respond({ content: [{ type: 'text', text }] });
          } catch (error) {
            return respond({
              content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
              isError: true,
            });
          }
        }
        if (call.data.name === 'hm_render_html') {
          try {
            const text = await handleRenderHtml(dataPort, lease.sessionId, lease.harnessId, call.data.arguments);
            return respond({ content: [{ type: 'text', text }] });
          } catch (error) {
            return respond({
              content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
              isError: true,
            });
          }
        }
        if (call.data.name === 'hm_session_read') {
          try {
            const text = await handleSessionRead(dataPort, redactor, lease.sessionId, lease.harnessId, call.data.arguments);
            return respond({ content: [{ type: 'text', text }] });
          } catch (error) {
            return respond({
              content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
              isError: true,
            });
          }
        }
        try {
          const text = await capabilities.dispatchLeaseTool(lease, call.data.name, call.data.arguments);
          return respond({ content: [{ type: 'text', text }] });
        } catch (error) {
          return respond({ content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true });
        }
      }
      default: return failure(-32601, 'Method not found');
    }
  });
}

async function handleBrowserOpen(
  pluginManager: PluginManager | undefined,
  dataPort: PluginMcpDataPort | undefined,
  leaseSessionId: string,
  hostHeader: string,
  rawArgs: Record<string, unknown>,
): Promise<string> {
  if (!pluginManager || !dataPort) {
    throw new Error('Built-in browser service is unavailable');
  }
  const parsed = browserOpenArgsSchema.safeParse(rawArgs);
  if (!parsed.success) {
    throw new Error(`Invalid hm_browser_open arguments: ${parsed.error.issues.map((i) => i.message).join('; ')}`);
  }
  const { path: relFilePath, url: directUrl, title } = parsed.data;
  if (!relFilePath && !directUrl) {
    throw new Error('hm_browser_open requires either "path" (workspace-relative file) or "url" (http/https URL)');
  }
  const session = await dataPort.getSession(leaseSessionId);
  if (!session) {
    throw new Error(`Session not found: ${leaseSessionId}`);
  }
  let targetUrl: string;
  if (relFilePath) {
    if (!session.cwd) {
      throw new Error('Session workspace directory is unavailable for path preview');
    }
    const cleaned = relFilePath.replace(/\\/g, '/').replace(/^\/+/, '');
    const workspaceRoot = path.resolve(session.cwd);
    const resolved = path.resolve(workspaceRoot, cleaned);
    const rel = path.relative(workspaceRoot, resolved);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error('Requested preview path is outside the session workspace');
    }
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      throw new Error(`Workspace file not found: ${relFilePath}`);
    }
    const encodedPath = rel.replace(/\\/g, '/').split('/').map(encodeURIComponent).join('/');
    targetUrl = `http://${hostHeader}/api/v1/sessions/${encodeURIComponent(session.id)}/preview/${encodedPath}`;
  } else {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(directUrl!);
    } catch {
      throw new Error('Invalid HTTP(S) URL');
    }
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
      throw new Error('Only http:// and https:// URLs are allowed in hm_browser_open');
    }
    targetUrl = parsedUrl.href;
  }

  const binding = pluginManager.resolveCapabilityBinding('browser.v1', {
    sessionId: session.id,
    workspaceId: session.workspaceId,
  });
  if (!binding.instanceId) {
    throw new Error('No built-in browser plugin (browser.v1) is bound');
  }
  const hostSvc = pluginManager.host.getServiceByInstance<{ open?: (url: string, sessionId?: string | null) => Promise<unknown> | unknown }>(
    binding.instanceId,
    'browser.v1',
  );
  const isolatedBrowser = !hostSvc?.open ? pluginManager.isolated?.getActive(binding.instanceId) : undefined;
  if (hostSvc?.open) {
    await hostSvc.open(targetUrl, session.id);
  } else if (isolatedBrowser?.process.alive) {
    await isolatedBrowser.process.call('service.invoke', {
      contract: 'browser.v1',
      method: 'open',
      args: [targetUrl, session.id],
    });
  } else {
    throw new Error(`Bound browser provider ${binding.instanceId} is not active`);
  }

  return JSON.stringify({
    ok: true,
    url: targetUrl,
    title: title ?? relFilePath ?? targetUrl,
    browserInstanceId: binding.instanceId,
    message: '已在 HarnessMate 内置桌面浏览器打开该页面预览；用户可在「插件工作页 → 桌面浏览器」或侧边栏文件预览中直接交互查看。',
  });
}

async function handleRenderHtml(
  dataPort: PluginMcpDataPort | undefined,
  leaseSessionId: string,
  leaseHarnessId: string,
  rawArgs: Record<string, unknown>,
): Promise<string> {
  if (!dataPort) {
    throw new Error('Session data service unavailable for hm_render_html');
  }
  const parsed = renderHtmlArgsSchema.safeParse(rawArgs);
  if (!parsed.success) {
    throw new Error(
      `Invalid hm_render_html arguments: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
    );
  }
  const args = parsed.data;
  const byteLength = Buffer.byteLength(args.html, 'utf8');
  if (byteLength > HTML_RENDER_MAX_BYTES) {
    throw new Error(
      `HTML payload (${byteLength} bytes) exceeds maximum allowed size (${HTML_RENDER_MAX_BYTES} bytes)`,
    );
  }
  const session = await dataPort.getSession(leaseSessionId);
  if (!session || session.status === 'archived') {
    throw new Error('Session is missing or archived');
  }
  const runs = await dataPort.listSessionRuns(leaseSessionId, 1);
  const turnId = runs[0]?.turnId ?? null;
  const now = Date.now();
  const renderId = `html_${now.toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  await dataPort.upsertTurnItem({
    itemId: `html:${renderId}`,
    schemaVersion: 2,
    sessionId: leaseSessionId,
    turnId,
    seq: session.lastSeq,
    instanceId: leaseHarnessId,
    driverId: session.harnessKind,
    blockType: 'html_render',
    status: 'completed',
    title: args.title,
    textBody: args.html,
    payload: {
      renderId,
      title: args.title,
      html: args.html,
      preferredHeightPx: args.preferredHeightPx,
      allowFullscreen: args.allowFullscreen,
      byteLength,
    },
    outputOmitted: false,
    omittedBytes: 0,
    createdAt: now,
    updatedAt: now,
  });

  return JSON.stringify({
    ok: true,
    renderId,
    itemId: `html:${renderId}`,
    title: args.title,
    byteLength,
  });
}

async function handleSessionRead(
  dataPort: PluginMcpDataPort | undefined,
  redactor: HandoffRedactor,
  leaseSessionId: string,
  leaseHarnessId: string,
  rawArgs: Record<string, unknown>,
): Promise<string> {
  if (!dataPort) {
    throw new Error('Session data service unavailable for hm_session_read');
  }
  const argsParsed = sessionReadArgsSchema.safeParse(rawArgs);
  if (!argsParsed.success) {
    throw new Error(`Invalid hm_session_read arguments: ${argsParsed.error.issues.map((i) => i.message).join('; ')}`);
  }
  const args = argsParsed.data;
  if (args.sessionId && args.sessionId !== leaseSessionId) {
    throw new Error('Session ID mismatch');
  }

  const session = await dataPort.getSession(leaseSessionId);
  if (!session || session.status === 'archived') {
    throw new Error('Session is missing or archived');
  }
  if (session.harnessId !== leaseHarnessId) {
    throw new Error('Harness lease mismatch');
  }
  if (session.status !== 'running' && session.status !== 'awaiting_approval') {
    throw new Error('hm_session_read is only available during an active session turn');
  }

  let redactedCount = 0;
  const redactedCategories = new Set<string>();
  const redactString = async (text: string): Promise<string> => {
    if (!text) return text;
    const res = await redactor.redact(text, { sessionId: leaseSessionId, source: 'mcp_session_read' });
    redactedCount += res.redactedCount;
    for (const cat of res.categories) redactedCategories.add(cat);
    return res.text;
  };

  if (args.itemId) {
    const item = await dataPort.getTurnItem(leaseSessionId, args.itemId);
    if (!item || item.sessionId !== leaseSessionId) {
      throw new Error(`Turn item not found in session: ${args.itemId}`);
    }
    if (item.blockType === 'reasoning') {
      throw new Error('Reasoning items are non-portable and excluded from hm_session_read');
    }
    // Paginate the redacted representation. Slicing raw text can split a
    // credential across pages and defeat pattern-based redaction.
    const redactedBody = await redactString(item.textBody);
    const totalChars = redactedBody.length;
    const start = Math.min(args.textOffset, totalChars);
    const end = Math.min(start + args.maxChars, totalChars);
    const slice = redactedBody.slice(start, end);
    const hasMore = end < totalChars;
    const nextTextOffset = hasMore ? end : null;

    const safeTitle = await redactString(item.title);
    const safeBody = slice;
    const safePayloadRes = await redactPayloadValue(item.payload, redactor, leaseSessionId, redactedCategories);
    redactedCount += safePayloadRes.count;

    return JSON.stringify({
      sessionId: leaseSessionId,
      item: {
        itemId: item.itemId,
        turnId: item.turnId,
        seq: item.seq,
        instanceId: item.instanceId,
        driverId: item.driverId,
        blockType: item.blockType,
        status: item.status,
        title: safeTitle,
        textBody: safeBody,
        payload: safePayloadRes.value,
        totalChars,
        textOffset: start,
        returnedChars: slice.length,
        hasMore,
        nextTextOffset,
        outputOmitted: item.outputOmitted,
        omittedBytes: item.omittedBytes,
      },
      redactedCount,
      redactedCategories: [...redactedCategories],
    });
  }

  const rawItems = await dataPort.listTurnItems(leaseSessionId, {
    afterSeq: args.afterSeq,
    blockTypes: args.blockTypes,
    limit: 2000,
  });
  const filtered = rawItems.filter(
    (item) =>
      item.blockType !== 'reasoning' &&
      (args.beforeSeq === undefined || item.seq < args.beforeSeq),
  );
  const page = filtered.slice(0, args.limit);
  let remainingChars = args.maxChars;
  let stoppedForMaxChars = false;
  let lastFullyReadSeq: number | null = null;
  let hasAnyTruncatedItem = false;
  const items: Array<Record<string, unknown>> = [];
  for (const item of page) {
    if (remainingChars <= 0) {
      stoppedForMaxChars = true;
      break;
    }
    // Paginate the redacted representation. Slicing raw text can split a
    // credential across pages and defeat pattern-based redaction.
    const redactedBody = await redactString(item.textBody);
    const totalChars = redactedBody.length;
    const start = Math.min(args.textOffset, totalChars);
    const sliceLen = Math.max(0, Math.min(remainingChars, totalChars - start));
    const end = start + sliceLen;
    const slice = redactedBody.slice(start, end);
    remainingChars = Math.max(0, remainingChars - slice.length);
    const itemHasMore = end < totalChars;
    if (itemHasMore) {
      hasAnyTruncatedItem = true;
    } else {
      lastFullyReadSeq = item.seq;
    }

    const safeTitle = await redactString(item.title);
    const safeBody = slice;
    const safePayloadRes = await redactPayloadValue(item.payload, redactor, leaseSessionId, redactedCategories);
    redactedCount += safePayloadRes.count;

    items.push({
      itemId: item.itemId,
      turnId: item.turnId,
      seq: item.seq,
      instanceId: item.instanceId,
      driverId: item.driverId,
      blockType: item.blockType,
      status: item.status,
      title: safeTitle,
      textBody: safeBody,
      payload: safePayloadRes.value,
      totalChars,
      textOffset: start,
      returnedChars: slice.length,
      hasMore: itemHasMore,
      nextTextOffset: itemHasMore ? end : null,
      outputOmitted: item.outputOmitted,
      omittedBytes: item.omittedBytes,
    });
  }

  const hasMoreItems = stoppedForMaxChars || hasAnyTruncatedItem || filtered.length > items.length;
  const nextAfterSeq = hasMoreItems ? lastFullyReadSeq : null;

  if (redactedCount < 0) {
    throw new HandoffRedactionError('Invalid redaction count');
  }

  return JSON.stringify({
    sessionId: leaseSessionId,
    items,
    totalMatched: filtered.length,
    hasMore: hasMoreItems,
    nextAfterSeq,
    redactedCount,
    redactedCategories: [...redactedCategories],
  });
}

async function handleListHarnessesTool(
  registry: HarnessRegistry,
  rawArgs: Record<string, unknown>,
): Promise<string> {
  const parsed = listHarnessesArgsSchema.safeParse(rawArgs);
  if (!parsed.success) {
    throw new Error(`Invalid hm_list_harnesses arguments: ${parsed.error.issues.map((i) => i.message).join('; ')}`);
  }
  const { harnessId, includeModels } = parsed.data;
  const all = await registry.probeAll(false);
  const selected = harnessId ? all.filter((info) => info.id === harnessId || info.instanceId === harnessId) : all;
  const emitModels = includeModels ?? Boolean(harnessId);
  const harnesses = await Promise.all(selected.map(async (info) => {
    const adapter = registry.get(info.id, info.providerInstanceId);
    const driverId = info.driverId ?? info.kind;
    const isConsumerAgy = isConsumerAgyTarget({
      instanceId: info.id,
      driverId,
      profile: adapter instanceof AgyAdapter ? adapter.getProfile() : null,
    });
    const workerStatus = isConsumerAgy && adapter instanceof AgyAdapter
      ? await adapter.getOfficialAcpWorkerStatus()
      : null;
    const officialAcpWorker = Boolean(workerStatus?.allowed);
    const delegationNote = isConsumerAgy && !officialAcpWorker
      ? workerStatus && !workerStatus.allowed && workerStatus.reason === 'verification_timeout'
        ? `Official AGY signature verification timed out (${workerStatus.detail ?? 'retry shortly'})`
        : workerStatus && !workerStatus.allowed && workerStatus.reason === 'verification_error'
          ? `Official AGY signature verification failed (${workerStatus.detail ?? 'system error'})`
          : 'Official signed Antigravity ACP worker is disabled or failed Google signature verification'
      : undefined;
    const models = info.models ?? [];
    return {
      targetInstanceId: info.id,
      kind: info.kind,
      driverId,
      displayName: info.displayName,
      health: info.health,
      supportsStrictReadOnly: adapter?.supportsStrictReadOnly === true,
      delegatable: !isConsumerAgy || officialAcpWorker,
      ...(delegationNote ? { delegationNote } : {}),
      defaultModelId: info.defaultModelId ?? null,
      reasoningEfforts: info.capabilities?.reasoningEfforts ?? [],
      modelCount: models.length,
      ...(emitModels
        ? {
            models: models.map((m) => ({
              id: m.id,
              displayName: m.displayName,
              group: m.group ?? null,
              isDefault: Boolean(m.isDefault),
              ...(m.supportedEfforts?.length ? { supportedEfforts: m.supportedEfforts } : {}),
            })),
          }
        : {}),
    };
  }));
  return JSON.stringify({ harnesses });
}

async function handleOrchestratorToolCall(
  orchestrator: OrchestratorService,
  parentSessionId: string,
  toolName: string,
  rawArgs: Record<string, unknown>,
): Promise<string> {
  switch (toolName) {
    case 'hm_delegate_task': {
      const parsed = DelegateSubagentRequestSchema.safeParse(rawArgs);
      if (!parsed.success) {
        throw new Error(
          `Invalid hm_delegate_task arguments: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
        );
      }
      const subagent = await orchestrator.delegateTask(parentSessionId, parsed.data);
      return JSON.stringify({
        ok: true,
        subagent,
      });
    }
    case 'hm_list_subagents': {
      const parsed = listSubagentsArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        throw new Error(`Invalid hm_list_subagents arguments: ${parsed.error.issues.map((i) => i.message).join('; ')}`);
      }
      const board = orchestrator.getBoard(parentSessionId);
      const subagents = orchestrator.listSubagents(parentSessionId, parsed.data);
      return JSON.stringify({
        parentSessionId,
        activeCount: board.activeCount,
        maxConcurrent: board.maxConcurrent,
        maxDepth: board.maxDepth,
        cohorts: board.cohorts.map(({ subagents: members, ...cohort }) => ({
          ...cohort,
          subagentIds: members.map((member) => member.subagentId),
          continuation: members.some((member) => member.parentContinuation === 'manual') || cohort.wakeupSkippedReason
            ? 'manual'
            : cohort.wakeupDelivered ? 'acknowledged' : cohort.wakeupQueued ? 'queued_or_sending'
            : cohort.status === 'running' ? 'waiting_for_workers' : 'not_confirmed',
        })),
        subagents,
      });
    }
    case 'hm_get_subagent_result': {
      const parsed = getSubagentResultArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        throw new Error(`Invalid hm_get_subagent_result arguments: ${parsed.error.issues.map((i) => i.message).join('; ')}`);
      }
      const result = orchestrator.getSubagentResult(parsed.data.subagentId);
      if (result.subagent.parentSessionId !== parentSessionId) {
        throw new Error(`Subagent ${parsed.data.subagentId} does not belong to parent session ${parentSessionId}`);
      }
      return JSON.stringify(result);
    }
    case 'hm_send_to_subagent': {
      const parsed = sendToSubagentArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        throw new Error(`Invalid hm_send_to_subagent arguments: ${parsed.error.issues.map((i) => i.message).join('; ')}`);
      }
      const existing = orchestrator.getSubagentResult(parsed.data.subagentId);
      if (existing.subagent.parentSessionId !== parentSessionId) {
        throw new Error(`Subagent ${parsed.data.subagentId} does not belong to parent session ${parentSessionId}`);
      }
      const res = await orchestrator.sendToSubagent(parsed.data.subagentId, parsed.data.text);
      return JSON.stringify({ ok: true, ...res });
    }
    case 'hm_stop_subagent': {
      const parsed = stopSubagentArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        throw new Error(`Invalid hm_stop_subagent arguments: ${parsed.error.issues.map((i) => i.message).join('; ')}`);
      }
      const existing = orchestrator.getSubagentResult(parsed.data.subagentId);
      if (existing.subagent.parentSessionId !== parentSessionId) {
        throw new Error(`Subagent ${parsed.data.subagentId} does not belong to parent session ${parentSessionId}`);
      }
      const subagent = await orchestrator.stopSubagent(parsed.data.subagentId, parsed.data.reason);
      return JSON.stringify({ ok: true, subagent });
    }
    default:
      throw new Error(`Unknown orchestrator tool: ${toolName}`);
  }
}
