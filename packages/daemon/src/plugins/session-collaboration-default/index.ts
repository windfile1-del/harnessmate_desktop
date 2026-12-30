import crypto from 'node:crypto';
import {
  SESSION_COLLABORATION_CONTRACT,
  SESSION_COLLABORATION_CONTRACT_VERSION,
  type PublicPortableSessionBundleV2,
  type ServiceMethodResult,
  type SessionCollaborationServiceV1,
  type SessionRecordDto,
  type SideChatMessageDto,
} from '@harnessmate/plugin-api';

const SESSION_LEDGER_CONTRACT = 'session.ledger.v1';
import type { CanonicalEvent, ReasoningEffort, Session } from '@harnessmate/protocol';
import {
  createSessionExplorerDataPortFromClient,
  SessionExplorerService,
  type SessionExplorerHooks,
  type SideChatStorePort,
} from '../../core/session-explorer-service.js';
import type { TaskLedgerService } from '../../core/task-ledger-service.js';
import type { HarnessRegistry } from '../../harnesses/registry.js';
import type { AdapterSessionHandle, HarnessAdapter } from '../../harnesses/types.js';
import type { HostPlugin } from '../../plugin-host/runtime/lifecycle.js';
import type { PluginManager } from '../plugin-manager.js';
import { SessionDataClient } from '../../core/session-data-client.js';
import { SearchFtsRepository } from '../session-search-fts/persistence.js';

export const SESSION_COLLABORATION_DEFAULT_PLUGIN_ID = 'hm.plugin.session-explorer';

function peerOk<T>(value: T): ServiceMethodResult<T> {
  return { ok: true, value };
}

function peerErr<T = never>(
  code: 'invalid_request' | 'not_found' | 'plugin_disabled' | 'conflict',
  message: string,
): ServiceMethodResult<T> {
  return { ok: false, error: { code, message } };
}

function toSessionDto(session: Session): SessionRecordDto {
  return {
    id: session.id,
    workspaceId: session.workspaceId,
    harnessId: session.harnessId,
    harnessKind: session.harnessKind,
    nativeSessionId: session.nativeSessionId,
    parentSessionId: session.parentSessionId ?? null,
    forkedFromTurnSeq: session.forkedFromTurnSeq ?? null,
    forkMode: session.forkMode === 'native' ? 'clean_fork' : session.forkMode === 'portable' ? 'with_context' : null,
    importMode: session.importMode ?? null,
    importSource: session.importSource ?? null,
    participatingHarnesses: session.participatingHarnesses,
    contextSyncMode: session.contextSyncMode,
    cwd: session.cwd,
    worktreeBranch: session.worktreeBranch ?? null,
    title: session.title,
    status: session.status,
    model: session.model,
    actualModel: session.actualModel ?? null,
    modelReroutedReason: session.modelReroutedReason ?? null,
    reasoningEffort: session.reasoningEffort,
    permissionMode: session.permissionMode,
    lastSeq: session.lastSeq,
    usage: session.usage,
    pendingApprovalCount: session.pendingApprovalCount,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  };
}

export function resolveSideChatExecutionConfig(params: {
  session: Pick<Session, 'harnessId' | 'harnessKind' | 'model' | 'reasoningEffort'>;
  adapter: Pick<HarnessAdapter, 'id' | 'kind' | 'capabilities'>;
  requestedModel?: string | null;
  requestedEffort?: ReasoningEffort | null;
}): {
  isSameEngine: boolean;
  model: string | null;
  reasoningEffort: ReasoningEffort | null;
} {
  const isSameEngine =
    params.adapter.id === params.session.harnessId &&
    params.adapter.kind === params.session.harnessKind;
  // Never bleed the main session's model into a different engine when no explicit model was requested
  const model =
    params.requestedModel !== undefined
      ? params.requestedModel
      : isSameEngine
        ? params.session.model
        : null;
  // Inherit reasoningEffort only when targeting the same engine and model, unless explicitly requested
  const rawEffort =
    params.requestedEffort !== undefined
      ? params.requestedEffort
      : isSameEngine && model === params.session.model
        ? (params.session.reasoningEffort ?? null)
        : null;
  const supported = params.adapter.capabilities.reasoningEfforts;
  const reasoningEffort =
    rawEffort && (supported.length === 0 || supported.includes(rawEffort))
      ? rawEffort
      : null;
  return { isSameEngine, model, reasoningEffort };
}

export interface SessionCollaborationRuntimeBridge {
  emitCanonical?: (
    sessionId: string,
    type: CanonicalEvent['type'],
    payload: Record<string, unknown>,
    turnId?: string | null,
  ) => CanonicalEvent | Promise<CanonicalEvent>;
  createSession?: SessionExplorerHooks['createSession'];
  deleteSession?: SessionExplorerHooks['deleteSession'];
  addWorkspace?: SessionExplorerHooks['addWorkspace'];
  tryNativeFork?: SessionExplorerHooks['tryNativeFork'];
  getLiveHandle?: (sessionId: string, harnessId: string) => AdapterSessionHandle | null | undefined;
  sideChatStore?: SideChatStorePort;
  onSessionImported?: SessionExplorerHooks['onSessionImported'];
}

export function createSessionCollaborationPlugin(params: {
  registry: HarnessRegistry;
  getPluginManager: () => PluginManager;
  bridge?: SessionCollaborationRuntimeBridge;
}): Omit<HostPlugin, 'id' | 'enabled' | 'revision'> {
  return {
    provides: [SESSION_COLLABORATION_CONTRACT, 'session-search'],
    apply(ctx) {
      let searchRepo: SearchFtsRepository | undefined;
      if (ctx.db) {
        searchRepo = new SearchFtsRepository(ctx.db);
        searchRepo.ensureMigrated();
      }
      let active = true;
      const pm = params.getPluginManager();
      const dataClient = new SessionDataClient(pm);
      const getTaskLedger = (): TaskLedgerService | undefined => {
        const currentPm = params.getPluginManager();
        const sel = currentPm.resolveServiceSelection(SESSION_LEDGER_CONTRACT, { allowSingleCandidate: true });
        if (sel.status === 'ready' && sel.instanceId) {
          const svc = currentPm.host.getServiceByInstance<TaskLedgerService>(sel.instanceId, 'ledger');
          if (svc) return svc;
        }
        return currentPm.host.get<TaskLedgerService>('ledger');
      };
      const dataPort = createSessionExplorerDataPortFromClient(dataClient, getTaskLedger);
      const explorer = new SessionExplorerService(dataPort, params.registry);
      explorer.attachSearchDeps({
        searchRepo,
        dataClient,
      });

      explorer.attachHooks({
        emitCanonical: async (sessionId, type, payload, turnId) => {
          if (params.bridge?.emitCanonical) {
            return await params.bridge.emitCanonical(sessionId, type, payload, turnId ?? null);
          }
          return await dataPort.appendEvent(sessionId, type, payload, turnId ?? null);
        },
        createSession: (req) => {
          if (!params.bridge?.createSession) {
            throw new Error('createSession runtime bridge unavailable');
          }
          return params.bridge.createSession(req);
        },
        addWorkspace: (rootPath, name) => {
          if (!params.bridge?.addWorkspace) {
            throw new Error('addWorkspace runtime bridge unavailable');
          }
          return params.bridge.addWorkspace(rootPath, name);
        },
        tryNativeFork: params.bridge?.tryNativeFork,
        deleteSession: params.bridge?.deleteSession,
        getTaskLedger,
        sideChatStore: params.bridge?.sideChatStore,
        onSessionImported: params.bridge?.onSessionImported,
        askSideChatModel: async (session, prompt, harnessId, model, options) => {
          const targetId = harnessId || session.harnessId;
          const adapter = params.registry.get(targetId);
          if (!adapter) {
            throw new Error(`未找到可用引擎：${targetId}`);
          }
          const execCfg = resolveSideChatExecutionConfig({
            session,
            adapter,
            requestedModel: model,
            requestedEffort: options?.reasoningEffort,
          });

          // Prefer genuine non-polluting native side chat only when targeting the same engine + model + effort
          // and the driver formally advertises native side-chat support.
          const matchesMainConfig =
            execCfg.isSameEngine &&
            (execCfg.model ?? null) === (session.model ?? null) &&
            (execCfg.reasoningEffort ?? null) === (session.reasoningEffort ?? null);
          const supportsNative = Boolean(
            adapter.supportsNativeSideChat || adapter.capabilitiesV2?.supportsNativeSideChat,
          );
          if (matchesMainConfig && supportsNative) {
            const liveHandle = params.bridge?.getLiveHandle?.(session.id, targetId) ?? null;
            const rawQuestion = options?.userText || prompt;
            const nativeAbort = new AbortController();
            const nativeTimer = setTimeout(() => nativeAbort.abort(), 90_000);
            try {
              if (liveHandle?.askNativeSideChat) {
                const nativeRes = await liveHandle.askNativeSideChat({
                  text: rawQuestion,
                  model: execCfg.model,
                  reasoningEffort: execCfg.reasoningEffort,
                  signal: nativeAbort.signal,
                });
                if (nativeRes.text && nativeRes.text.trim()) {
                  return {
                    text: nativeRes.text.trim(),
                    mode: 'native',
                    model: nativeRes.model !== undefined ? nativeRes.model : execCfg.model,
                    reasoningEffort: execCfg.reasoningEffort,
                  };
                }
              } else if (session.nativeSessionId && adapter.askNativeSideChat) {
                const nativeRes = await adapter.askNativeSideChat({
                  cwd: session.cwd,
                  nativeSessionId: session.nativeSessionId,
                  text: rawQuestion,
                  model: execCfg.model,
                  reasoningEffort: execCfg.reasoningEffort,
                  signal: nativeAbort.signal,
                });
                if (nativeRes.text && nativeRes.text.trim()) {
                  return {
                    text: nativeRes.text.trim(),
                    mode: 'native',
                    model: nativeRes.model !== undefined ? nativeRes.model : execCfg.model,
                    reasoningEffort: execCfg.reasoningEffort,
                  };
                }
              }
            } catch {
              // Honestly fall back to read-only context-injection mode when native side-chat fails
            } finally {
              clearTimeout(nativeTimer);
            }
          }

          const turnId = `scturn_${crypto.randomBytes(5).toString('hex')}`;
          const handle = await adapter.createSession({
            cwd: session.cwd,
            model: execCfg.model,
            reasoningEffort: execCfg.reasoningEffort,
            permissionMode: 'plan',
            strictReadOnly: true,
          });
          let accumulated = '';
          let finalText = '';
          let confirmedModel: string | null = execCfg.model;
          try {
            const reply = await new Promise<string>((resolve, reject) => {
              let settled = false;
              const finish = (fn: () => void) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                unsub();
                fn();
              };
              const timer = setTimeout(() => {
                void handle.interrupt().catch(() => {});
                finish(() => {
                  const partial = (finalText || accumulated).trim();
                  if (partial) resolve(partial);
                  else reject(new Error('侧聊请求超时（90s）'));
                });
              }, 90_000);
              const unsub = handle.onEvent((ev) => {
                if (ev.type === 'model.confirmed' && ev.actualModel) {
                  confirmedModel = ev.actualModel;
                } else if (ev.type === 'config.confirmed' && ev.model) {
                  confirmedModel = ev.model;
                } else if (ev.type === 'message.assistant.delta' && ev.text) {
                  accumulated += ev.text;
                } else if (ev.type === 'message.assistant.completed' && ev.text) {
                  finalText = ev.text;
                } else if (ev.type === 'approval.requested') {
                  // Side chat is strictly read-only; never block on interactive approvals
                  void handle.resolveApproval(ev.nativeRequestId, 'deny').catch(() => {});
                } else if (ev.type === 'turn.completed') {
                  finish(() => resolve((finalText || accumulated).trim()));
                } else if (ev.type === 'turn.failed') {
                  finish(() => reject(new Error(ev.message || '引擎执行失败')));
                } else if (ev.type === 'turn.cancelled') {
                  finish(() => reject(new Error('侧聊请求已取消')));
                }
              });
              void handle.sendTurn({
                turnId,
                text: prompt,
                model: execCfg.model,
                reasoningEffort: execCfg.reasoningEffort,
                permissionMode: 'plan',
              }).catch((err) => {
                finish(() => reject(err instanceof Error ? err : new Error(String(err))));
              });
            });
            return {
              text: reply || null,
              mode: 'context_injection',
              model: confirmedModel,
              reasoningEffort: execCfg.reasoningEffort,
            };
          } finally {
            await handle.dispose().catch(() => {});
          }
        },
      });

      const mapSideChat = (sessionId: string, msg: ReturnType<SessionExplorerService['getSideChat']>[number]): SideChatMessageDto => ({
        id: msg.id,
        sessionId,
        role: msg.role,
        text: msg.text,
        harnessId: msg.harnessId ?? 'unknown',
        model: msg.model ?? null,
        ...(msg.reasoningEffort !== undefined ? { reasoningEffort: msg.reasoningEffort } : {}),
        ...(msg.mode ? { mode: msg.mode } : {}),
        ...(msg.contextMeta ? { contextMeta: msg.contextMeta } : {}),
        createdAt: msg.createdAt,
      });

      const serviceV1: SessionCollaborationServiceV1 = {
        async forkSession(request) {
          if (!active) return peerErr('plugin_disabled', '会话分叉与协作插件已停用');
          try {
            const res = await explorer.forkSession(request.sessionId, {
              targetHarnessId: request.targetHarnessId,
              fromTurnSeq: request.fromTurnSeq,
              title: request.title,
              createWorktree: request.createWorktree,
              worktreeBranch: request.worktreeBranch,
            });
            return peerOk({
              session: toSessionDto(res.session),
              forkMode: res.modeUsed,
              handoffPreview: { notice: res.notice, forkedFromTurnSeq: res.session.forkedFromTurnSeq ?? request.fromTurnSeq ?? null },
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return peerErr(msg.includes('not found') ? 'not_found' : 'invalid_request', msg);
          }
        },
        async mergeBack(request) {
          if (!active) return peerErr('plugin_disabled', '会话分叉与协作插件已停用');
          try {
            const res = await explorer.mergeBack(request.childSessionId, {
              summaryOverride: request.summary,
              includeTouchedFiles: request.pinnedFacts ? true : undefined,
            });
            return peerOk(res as unknown as Record<string, unknown>);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return peerErr(msg.includes('not found') ? 'not_found' : 'invalid_request', msg);
          }
        },
        async getSideChat(request) {
          if (!active) return peerErr('plugin_disabled', '会话分叉与协作插件已停用');
          const list = explorer.getSideChat(request.sessionId).map((m) => mapSideChat(request.sessionId, m));
          return peerOk({ messages: list });
        },
        async clearSideChat(request) {
          if (!active) return peerErr('plugin_disabled', '会话分叉与协作插件已停用');
          explorer.clearSideChat(request.sessionId);
          return peerOk({ ok: true });
        },
        async sendSideChat(request) {
          if (!active) return peerErr('plugin_disabled', '会话分叉与协作插件已停用');
          try {
            const res = await explorer.sendSideChat(request.sessionId, {
              text: request.text,
              harnessId: request.harnessId,
              model: request.model,
              ...(request.reasoningEffort !== undefined
                ? { reasoningEffort: request.reasoningEffort as ReasoningEffort | null }
                : {}),
            });
            return peerOk({
              messages: res.messages.map((m) => mapSideChat(request.sessionId, m)),
              reply: mapSideChat(request.sessionId, res.reply),
            });
          } catch (err) {
            return peerErr('invalid_request', err instanceof Error ? err.message : String(err));
          }
        },
        async promoteSideChatToFork(request) {
          if (!active) return peerErr('plugin_disabled', '会话分叉与协作插件已停用');
          try {
            const res = await explorer.promoteSideChatToFork(request.sessionId, {
              title: request.title,
              targetHarnessId: request.targetHarnessId,
              createWorktree: request.createWorktree,
            });
            return peerOk({
              session: toSessionDto(res.session),
              forkMode: res.modeUsed,
            });
          } catch (err) {
            return peerErr('invalid_request', err instanceof Error ? err.message : String(err));
          }
        },
        async exportSession(request) {
          if (!active) return peerErr('plugin_disabled', '会话分叉与协作插件已停用');
          try {
            const res = await explorer.exportSession(request.sessionId, request.format, {
              redact: request.redact,
            });
            if (res.format === 'markdown') {
              return peerOk({
                format: 'markdown',
                filename: res.filename,
                contentType: 'text/markdown',
                content: res.markdown,
              });
            }
            return peerOk({
              format: 'json_bundle',
              filename: res.filename,
              contentType: 'application/json',
              content: res.bundle as unknown as PublicPortableSessionBundleV2,
            });
          } catch (err) {
            return peerErr('not_found', err instanceof Error ? err.message : String(err));
          }
        },
        async importSessionBundle(request) {
          if (!active) return peerErr('plugin_disabled', '会话分叉与协作插件已停用');
          try {
            const session = await explorer.importSessionBundle({
              bundle: request.bundle as unknown as Parameters<SessionExplorerService['importSessionBundle']>[0]['bundle'],
              workspaceId: request.workspaceId,
              titleOverride: request.titleOverride,
            });
            return peerOk({ session: toSessionDto(session) });
          } catch (err) {
            return peerErr('invalid_request', err instanceof Error ? err.message : String(err));
          }
        },
      };

      ctx.provide('session-search', explorer);
      ctx.provide(SESSION_COLLABORATION_CONTRACT, serviceV1, {
        version: SESSION_COLLABORATION_CONTRACT_VERSION,
        metadata: { title: '会话分叉、Side Chat 与导入导出中心' },
      });

      ctx.effect(() => () => {
        active = false;
        explorer.dispose();
      });
    },
  };
}
