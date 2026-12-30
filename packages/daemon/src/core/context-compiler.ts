import { workspacePath, nonzeroExit } from './tool-outcome.js';
import type { HandoffReceipt } from './handoff-snapshot.js';
import type { SessionTaskState } from '@harnessmate/protocol';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  CanonicalEvent,
  ContextInjectionDriver,
  ContextPreview,
  ContextSyncMode,
  HandoffDeliveryStatus,
  HarnessHistoryInjectionMode,
  HarnessKind,
  Session,
  SessionHandoffRecord,
  SessionHarnessBinding,
  TurnBlockRecord,
} from '@harnessmate/protocol';
export interface ContextCompilerStorePort {
  getLatestHandoffRecord(sessionId: string, toInstanceId: string): SessionHandoffRecord | null;
  createHandoffRecord(record: SessionHandoffRecord): SessionHandoffRecord;
  updateHandoffDeliveryStatus(
    handoffId: string,
    status: HandoffDeliveryStatus,
    confirmedAt?: number | null,
  ): void;
  readEvents?(sessionId: string, afterSeq: number, throughSeq: number): Promise<CanonicalEvent[]>;
  iterateEvents?(sessionId: string, afterSeq?: number, throughSeq?: number): Iterable<CanonicalEvent>;
  readTurnItems?(sessionId: string, opts: { afterSeq: number; afterItemId?: string; limit: number }): Promise<TurnBlockRecord[]>;
  listTurnItems?(sessionId: string, opts?: { afterSeq?: number; limit?: number }): TurnBlockRecord[];
  getLastHandoffReceipt?(
    sessionId: string,
    harnessId: string,
    nativeSessionId: string,
    throughSeq?: number,
  ): HandoffReceipt | undefined | Promise<HandoffReceipt | undefined>;
  resetBinding?(sessionId: string, harnessId: string, isCurrentHarness: boolean): void | Promise<void>;
  setSessionBindingExact?(
    sessionId: string,
    harnessId: string,
    patch: { nativeSessionId: string | null; syncedUpToSeq: number; driverUsed: ContextInjectionDriver | null },
  ): void;
  updateSession?(sessionId: string, patch: { nativeSessionId: string | null }): void;
}
import type { getGitStatusSummary } from './git-service.js';
import type { TaskLedgerService } from './task-ledger-service.js';
import { composeSnapshot, type HandoffSnapshot } from './handoff-snapshot.js';
import {
  HandoffRedactor,
  type HandoffRedactContext,
  type HandoffRedactHook,
} from './handoff-redactor.js';
import type { PluginEvents } from '../plugin-host/runtime/events.js';
import type { ContextCompressorProvider } from './context-compression-service.js';
import { PluginApiError, type Disposer, type HandoffComposeEvent } from '@harnessmate/plugin-api';

import type { PortableHistoryMessage } from '../harnesses/types.js';

export type CodexInjectMessageItem = PortableHistoryMessage;

export type HandoffForceFreshReason = 'uncertain_previous_delivery' | 'context_budget_overflow';

export interface HandoffDeliveryLifecycle {
  stagePending(params: {
    turnId?: string | null;
    driver: ContextInjectionDriver;
    fromInstanceId?: string | null;
    bindingPrepared?: boolean;
  }): string | Promise<string>;
  confirmDelivery(handoffId: string): void | Promise<void>;
  failDelivery(handoffId: string, resetBinding?: boolean, uncertain?: boolean): void | Promise<void>;
}

export interface CompiledContextPacket {
  preview: ContextPreview;
  snapshot: HandoffSnapshot;
  /** Full compiled context block (Block A + B + C + D) for ACP embeddedContext / Claude stdin / Envelope */
  deltaMarkdown: string;
  /** Vendor-neutral portable structured history items for drivers supporting native_items injection */
  portableItems: PortableHistoryMessage[];
  /** Objective text for drivers supporting native goal state */
  objective: string;
  /** Highest event seq covered by this compiled context */
  coveredUpToSeq: number;
  /** True when target harness needs context injection before executing the next turn */
  syncNeeded: boolean;
  /** True when previous pending delivery or context overflow forces a fresh native thread */
  forceFreshNativeSession?: boolean;
  forceFreshReason?: HandoffForceFreshReason | null;
  redaction?: {
    redactedCount: number;
    categories: string[];
  };
  omitted?: {
    count: number;
    itemIds: string[];
    mcpPullAvailable: boolean;
    mcpPullInstruction?: string;
  };
  workspaceAnchor?: {
    workspaceDigest: string;
    mutatedSinceTargetLastTurn: boolean;
    mutatedFiles: string[];
  };
  deliveryLifecycle?: HandoffDeliveryLifecycle;
}

interface CompiledTurn {
  turnId: string;
  startSeq: number;
  endSeq: number;
  harnessId: string;
  model: string | null;
  userText: string;
  attachmentNotes: string[];
  tools: Array<{
    toolName: string;
    toolKind: string;
    summary: string;
    status: string;
    outputExcerpt: string;
    diffExcerpt: string;
  }>;
  assistantText: string;
  interrupted?: 'cancelled' | 'failed';
  errorMessage: string | null;
}

export class ContextCompiler {
  private readonly sections = new Map<string, { source: string; order: number; text: string }>();

  constructor(
    private readonly store: ContextCompilerStorePort,
    private readonly taskLedger: TaskLedgerService | {
      get(sessionId: string): Promise<SessionTaskState | null>;
      renderLedgerMarkdown?: TaskLedgerService['renderLedgerMarkdown'];
    },
    readonly options: { budgetTokens: number; autoAttach: boolean },
    private readonly gitStatus: (cwd: string) => ReturnType<typeof getGitStatusSummary> | undefined,
    private readonly events: PluginEvents,
    private readonly collectIsolatedSections?: (event: HandoffComposeEvent) => Promise<Array<{ id: string; source: string; order: number; text: string }>>,
    private readonly redactor: HandoffRedactor = new HandoffRedactor(),
    private readonly getCompressor?: () => ContextCompressorProvider | undefined,
  ) {}

  private async readEventsRange(sessionId: string, afterSeq: number, throughSeq: number): Promise<CanonicalEvent[]> {
    if (this.store.readEvents) {
      return this.store.readEvents(sessionId, afterSeq, throughSeq);
    }
    if (this.store.iterateEvents) {
      return [...this.store.iterateEvents(sessionId, afterSeq, throughSeq)];
    }
    return [];
  }

  registerRedactor(hook: HandoffRedactHook): Disposer {
    return this.redactor.registerHook(hook);
  }

  registerSection(source: string, section: { id: string; order?: number; text: string }): Disposer {
    if (!/^[a-z0-9._-]{1,64}$/i.test(source) || !/^[a-z0-9._-]{1,48}$/i.test(section.id)) {
      throw new PluginApiError('E_INVALID_INPUT', '交接段落来源或 ID 无效');
    }
    const id = `${source}.${section.id}`;
    if (this.sections.has(id)) throw new PluginApiError('E_CONFLICT', `交接段落 ${id} 已注册`);
    if (this.sections.size >= 32 || section.text.length > 12_000) {
      throw new PluginApiError('E_LIMIT_EXCEEDED', '交接段落超出限制');
    }
    const registration = { source, order: section.order ?? 500, text: section.text };
    this.sections.set(id, registration);
    return () => { if (this.sections.get(id) === registration) this.sections.delete(id); };
  }

  /**
   * Compiles the exact incremental context packet required to bring
   * `targetHarnessId` up to date with `session` up to `upToSeq`.
   * Strictly side-effect free (safe for read-only previews).
   */
  async compile(opts: {
    session: Session;
    targetHarnessId: string;
    targetHarnessKind: HarnessKind;
    binding: SessionHarnessBinding | null;
    syncMode?: ContextSyncMode;
    excludeTurnId?: string;
    upToSeq?: number;
    budgetTokens?: number;
    modelContextWindow?: number;
    nativeUsedTokens?: number;
    currentUserText?: string;
    redactHooks?: HandoffRedactHook[];
  }): Promise<CompiledContextPacket> {
    const { session, targetHarnessId, targetHarnessKind, binding } = opts;
    const referenceOnly = targetHarnessKind === 'agy' || targetHarnessKind === 'acp';
    const syncMode = opts.syncMode ?? session.contextSyncMode ?? 'auto';
    let budgetTokens = opts.budgetTokens ?? this.options.budgetTokens;
    const targetSeq = opts.upToSeq ?? session.lastSeq;

    const latestHandoff = this.store.getLatestHandoffRecord(session.id, targetHarnessId);
    const uncertainPreviousDelivery =
      latestHandoff?.deliveryStatus === 'pending' ||
      latestHandoff?.deliveryStatus === 'uncertain';

    let forceFreshNativeSession = uncertainPreviousDelivery;
    let forceFreshReason: HandoffForceFreshReason | null = uncertainPreviousDelivery
      ? 'uncertain_previous_delivery'
      : null;

    let syncedUpToSeq =
      !binding?.nativeSessionId || syncMode === 'full_ledger' || uncertainPreviousDelivery
        ? 0
        : Math.min(binding?.syncedUpToSeq ?? 0, targetSeq);
    let isWarmBinding = syncedUpToSeq > 0;

    const taskState = 'getOrCreate' in this.taskLedger
      ? this.taskLedger.getOrCreate(session)
      : await (async () => {
          const thirdParty = this.taskLedger as { get?: (sessionId: string) => Promise<SessionTaskState | null> };
          const remote = typeof thirdParty.get === 'function' ? await thirdParty.get(session.id) : null;
          if (remote) return remote;
          return {
            sessionId: session.id,
            objective: '',
            steps: [],
            decisions: [],
            touchedFiles: [],
            verifications: [],
            blockers: [],
            pinnedFacts: [],
            rollingSummary: '',
            summarizedUpToSeq: 0,
            version: 1,
            ledgerFilePath: null,
            updatedAt: Date.now(),
          };
        })();
    const ledgerMarkdown = typeof this.taskLedger.renderLedgerMarkdown === 'function'
      ? this.taskLedger.renderLedgerMarkdown(taskState, session, referenceOnly ? 'reference' : 'directive')
      : [
          '## Task State Ledger',
          taskState.objective ? `- Objective: ${taskState.objective}` : '',
          taskState.decisions.length ? `- Decisions: ${taskState.decisions.join('; ')}` : '',
          taskState.failedAttempts?.length
            ? `- Failed Attempts: ${taskState.failedAttempts.map((fa) => `${fa.summary}: ${fa.failureReason}`).join('; ')}`
            : '',
          taskState.blockers.length ? `- Blockers: ${taskState.blockers.join('; ')}` : '',
        ].filter(Boolean).join('\n');

    // Sync needed if there are un-synced turns OR a cold binding on a session with pre-seeded task ledger
    const hasLedgerFacts =
      Boolean(taskState.objective) ||
      taskState.pinnedFacts.length > 0 ||
      taskState.steps.length > 0 ||
      taskState.decisions.length > 0 ||
      taskState.blockers.length > 0 ||
      (taskState.failedAttempts?.length ?? 0) > 0;

    let rawEvents = await this.readEventsRange(session.id, syncedUpToSeq, targetSeq);

    const workspaceInfo = await inspectWorkspaceTruth(
      session,
      taskState.ledgerFilePath,
      this.gitStatus,
      taskState.touchedFiles,
    );

    const previousHandoffDigest =
      typeof latestHandoff?.snapshot?.workspaceDigest === 'string'
        ? latestHandoff.snapshot.workspaceDigest
        : null;
    let mutatedFiles = extractMutatedFilesFromEvents(
      rawEvents,
      session.cwd,
      targetHarnessId,
      opts.excludeTurnId,
    );
    let mutatedSinceTargetLastTurn =
      isWarmBinding &&
      (mutatedFiles.length > 0 ||
        (previousHandoffDigest !== null && previousHandoffDigest !== workspaceInfo.workspaceDigest));

    const buildWorkspaceText = (mutated: boolean, files: string[]) => {
      if (!mutated) return workspaceInfo.blockText;
      const detail = files.length > 0
        ? files.map((f) => `\`${f}\``).join(', ')
        : 'workspace digest changed';
      return `${workspaceInfo.blockText}\n- **[WORKSPACE_MUTATED_SINCE_LAST_TURN]**: Workspace files changed since your last turn (${detail}). Re-read affected files from disk before making edits.`;
    };

    let rawWorkspaceTruthBlock = buildWorkspaceText(mutatedSinceTargetLastTurn, mutatedFiles);

    // Check warm context window budget overflow -> auto-fresh native thread
    // Only evaluate overflow when this warm binding actually needs to inject
    // external context (cross-harness turns or subagent cohort results).
    // Same-engine continuations (including native compaction or retrying an
    // interrupted turn on the same harness) must keep their existing native
    // thread instead of splitting into a new thread.
    if (isWarmBinding) {
      const prelimTurns = groupEventsIntoTurns(rawEvents, session.harnessId, opts.excludeTurnId);
      const hasExternalCohortResults = rawEvents.some(
        (ev) =>
          ev.type === 'subagent.cohort_completed' &&
          typeof ev.payload.summaryMarkdown === 'string' &&
          ev.payload.summaryMarkdown.trim().length > 0,
      );
      const hasCrossHarnessTurns = prelimTurns.some(
        (turn) =>
          (turn.userText || turn.assistantText || turn.tools.length > 0) &&
          turn.harnessId !== targetHarnessId,
      );
      const needsExternalHandoff = hasCrossHarnessTurns || hasExternalCohortResults;
      const fixedTokensPre =
        estimateTokens(rawWorkspaceTruthBlock) + estimateTokens(ledgerMarkdown.trim()) + 320;
      // Only trust the wire report for this exact engine, thread and model.
      // Session-wide usage accumulates across engines and cannot drive resets.
      const report = rawEvents.slice().reverse().map(ev => ev.type === 'usage.updated'
        ? ev.payload.contextSnapshot as Record<string,unknown> | undefined : undefined)
        .find(s => s && s.harnessId === targetHarnessId && s.nativeSessionId === binding?.nativeSessionId &&
          s.requestedModel === binding?.lastModel && (s.actualModel ?? null) === (binding?.lastActualModel ?? null) &&
          (session.harnessId !== targetHarnessId || session.model === s.requestedModel));
      const explicit = opts.modelContextWindow !== undefined && opts.nativeUsedTokens !== undefined;
      const window = explicit ? opts.modelContextWindow : report?.modelContextWindow;
      const used = explicit ? opts.nativeUsedTokens : report?.contextTokens;
      let windowOverflow = false;
      if (needsExternalHandoff &&
          typeof window === 'number' && Number.isSafeInteger(window) && window > 0 &&
          typeof used === 'number' && Number.isSafeInteger(used) && used >= 0) {
        const workReserve = Math.min(Math.max(16_000, Math.ceil(window * .25)), Math.ceil(window * .5));
        const remainingWindow = window - used - estimateTokens(opts.currentUserText ?? '') - workReserve;
        windowOverflow = remainingWindow < Math.min(budgetTokens, Math.max(2000, fixedTokensPre + 400));
        if (!windowOverflow) budgetTokens = Math.min(budgetTokens, remainingWindow);
      }
      // A verbose ledger alone must not evict a valid native thread.
      if (windowOverflow) {
        forceFreshNativeSession = true;
        forceFreshReason = 'context_budget_overflow';
        syncedUpToSeq = 0;
        isWarmBinding = false;
        rawEvents = await this.readEventsRange(session.id, 0, targetSeq);
        mutatedFiles = extractMutatedFilesFromEvents(
          rawEvents,
          session.cwd,
          targetHarnessId,
          opts.excludeTurnId,
        );
        mutatedSinceTargetLastTurn = false;
        rawWorkspaceTruthBlock = buildWorkspaceText(false, mutatedFiles);
      }
    }

    const useReceipt = isWarmBinding && !forceFreshNativeSession && (referenceOnly || syncMode==='delta_only');
    const previous = useReceipt && binding?.nativeSessionId
      ? (this.store.getLastHandoffReceipt
          ? await this.store.getLastHandoffReceipt(session.id,targetHarnessId,binding.nativeSessionId,targetSeq)
          : extractLastHandoffReceiptFromEvents(await this.readEventsRange(session.id,0,targetSeq),targetHarnessId,binding.nativeSessionId))
      : undefined;
    const turns = groupEventsIntoTurns(rawEvents, session.harnessId, opts.excludeTurnId);
    // Cohort events belong to the parent session and have no turnId. Read them
    // independently of the transcript, including on a warm same-engine resume.
    const results = rawEvents.filter(ev => ev.type === 'subagent.cohort_completed'
      && typeof ev.payload.summaryMarkdown === 'string' && ev.payload.summaryMarkdown.trim());
    const interruptions = turns.filter(t => t.interrupted && t.userText);
    const rawUnsyncedTurns = turns.filter(
      (turn) =>
        (turn.userText || turn.assistantText || turn.tools.length > 0) &&
        (!isWarmBinding || turn.harnessId !== targetHarnessId || turn.interrupted),
    );

    const redactCtx: HandoffRedactContext = {
      sessionId: session.id,
      source: 'handoff_compile',
      targetHarnessId,
    };
    let compilerRedactedCount = 0;
    const redactedCategories = new Set<string>();
    const redactField = async (value: string): Promise<string> => {
      if (!value) return value;
      const res = await this.redactor.redact(value, redactCtx, opts.redactHooks);
      compilerRedactedCount += res.redactedCount;
      for (const cat of res.categories) {
        redactedCategories.add(cat);
      }
      return res.text;
    };

    const unsyncedTurns: CompiledTurn[] = [];
    for (const turn of rawUnsyncedTurns) {
      const redactedTools: CompiledTurn['tools'] = [];
      for (const tool of turn.tools) {
        redactedTools.push({
          ...tool,
          summary: await redactField(tool.summary),
          outputExcerpt: await redactField(tool.outputExcerpt),
          diffExcerpt: await redactField(tool.diffExcerpt),
        });
      }
      const redactedAttachments: string[] = [];
      for (const note of turn.attachmentNotes) {
        redactedAttachments.push(await redactField(note));
      }
      unsyncedTurns.push({
        ...turn,
        userText: await redactField(turn.userText),
        attachmentNotes: redactedAttachments,
        tools: redactedTools,
        assistantText: await redactField(turn.assistantText),
        errorMessage: turn.errorMessage ? await redactField(turn.errorMessage) : null,
      });
    }

    const needsHistory =
      results.length > 0 || unsyncedTurns.length > 0 ||
      (!isWarmBinding && hasLedgerFacts && targetSeq > 1) ||
      (forceFreshNativeSession && (unsyncedTurns.length > 0 || hasLedgerFacts));

    // Block A: Live Workspace Truth Anchor (redacted)
    const workspaceTruthBlock = await redactField(rawWorkspaceTruthBlock);

    // Block B: Structured Task State Ledger (redacted)
    const ledgerBlock = await redactField(ledgerMarkdown.trim());

    const safeObjective = await redactField(taskState.objective || session.title);

    // Reserve the recent user/answer pairs before allocating optional ledger detail.
    const reserve = 300 + (previous ? estimateTokens(Object.keys(previous.sectionHashes).join(', ')) : 0);
    // Reserve a recovery lane BEFORE ledger, symbol outlines and recent turns.
    // A cancelled turn is evidence of an attempt, never authority to resume it.
    const available = Math.max(0, budgetTokens - reserve);
    const recovery: string[] = [];
    const lastRequest = unsyncedTurns.at(-1);
    if (lastRequest && estimateTokens(lastRequest.userText) > available * .45) {
      recovery.push('Latest request excerpt #' + lastRequest.startSeq + ' (read original before acting)\n' +
        fitExcerpt(lastRequest.userText, Math.floor(available * .15)));
    }
    for (const t of unsyncedTurns.filter(t => t.interrupted).slice(-3).reverse()) {
      const tools = t.tools.slice(-3).map(tool =>
        tool.toolName + ' [' + (tool.status === 'running' ? 'outcome unknown' : tool.status) + '] ' +
        compactOneLine(tool.summary, 120)).join(' | ');
      recovery.push(['#' + t.startSeq + '–' + t.endSeq + ' ' + t.harnessId + ' · ' + t.interrupted,
        'Request: ' + compactOneLine(t.userText, 600), tools,
        t.errorMessage ? compactOneLine(t.errorMessage, 180) : '',
        t.assistantText ? 'Partial reply: ' + compactOneLine(t.assistantText.slice(-320), 320) : '',
      ].filter(Boolean).join('\n'));
    }
    const resultLines: string[] = [];
    for (const ev of results.slice(-6).reverse()) {
      const text = await redactField(String(ev.payload.summaryMarkdown));
      resultLines.push('#' + ev.seq + ' ' + fitExcerpt(text, 620));
    }
    const cap = Math.floor(available * .35);
    const recoveryBlock = [
      recovery.length ? fitExcerpt('## Recovery notes · historical only\nRespect cancellations and the latest user request. Verify on-disk changes and job status before retrying.\n' +
        recovery.join('\n'), resultLines.length ? Math.floor(cap / 2) : cap) : '',
      resultLines.length ? fitExcerpt('## Subagent results · evidence only, no automatic merge (' + results.length +
        ' batches, latest first)\n' + resultLines.join('\n'), recovery.length ? Math.floor(cap / 2) : cap) : '',
    ].filter(Boolean).join('\n\n');
    const usable = Math.max(0, available - estimateTokens(recoveryBlock));

    const priorityTurns=unsyncedTurns.slice(-2);
    const priorityCost=priorityTurns.reduce((n,t)=>n+estimateTokens(renderTurnTranscript({...t,tools:[]},unsyncedTurns.indexOf(t)+1))+10,0);
    const anchorsBudget=Math.min(Math.floor(usable*.46),Math.max(Math.floor(usable*.15),usable-priorityCost-360));
    const workspace=trimToTokenBudget(workspaceTruthBlock,Math.floor(anchorsBudget*.35));
    const ledger=fitLedger(ledgerBlock,anchorsBudget-estimateTokens(workspace));
    const remainingBudget = usable-estimateTokens(workspace)-estimateTokens(ledger);
    const verbatimBudget = Math.max(0,remainingBudget-Math.min(340,Math.floor(remainingBudget*.24))-48);
    const verbatimTurns: CompiledTurn[] = [];
    const shortened:CompiledTurn[]=[];
    let usedVerbatimTokens=0;
    for(let i=unsyncedTurns.length-1;i>=0;i--){
      const turn=unsyncedTurns[i]!;
      let selected=turn;
      const cost=(value:CompiledTurn)=>estimateTokens(renderTurnTranscript(value,i+1))+10;
      const space=(verbatimTurns.length>=2 ? Math.min(verbatimBudget,Math.floor(remainingBudget*.72)) : verbatimBudget)-usedVerbatimTokens;
      const previousTurn=i===unsyncedTurns.length-1?unsyncedTurns[i-1]:undefined;
      const protect=previousTurn?estimateTokens(renderTurnTranscript({...previousTurn,tools:[]},i))+10:0;
      if(cost(turn)>space-Math.min(protect,Math.max(0,space-cost({...turn,tools:[]}))) && verbatimTurns.length<2){
        selected={...turn,tools:[]};
        if(cost(selected)>space){
          // Keep complete paragraphs, newest conclusion first. If even the user
          // request is larger than the packet, leave it recoverable by item ID.
          const base={...selected,assistantText:''};
          const answer=fitConclusion(turn.assistantText,space-cost(base)-18);
          selected={...base,assistantText:answer};
        }
      }
      if(cost(selected)>space)break;
      if(selected!==turn)shortened.push(turn);
      verbatimTurns.unshift(selected);
      usedVerbatimTokens+=cost(selected);
      if(usedVerbatimTokens>remainingBudget*.74 && verbatimTurns.length>=2)break;
    }
    const digestBudget=Math.max(0,remainingBudget-usedVerbatimTokens-48);

    const overflowCount = unsyncedTurns.length - verbatimTurns.length;
    const overflowTurns = overflowCount > 0 ? unsyncedTurns.slice(0, overflowCount) : [];

    // Collect omitted TurnBlockRecord item IDs for hm_session_read pull-on-demand
    const omittedInfo = await collectOmittedItemIds(
      this.store,
      session.id,
      syncedUpToSeq,
      targetSeq,
      [...overflowTurns,...shortened],
      budgetTokens,
      referenceOnly,
    );
    let mcpPullInstruction = omittedInfo.count > 0
      ? [
          '### Omitted Context Recovery (`hm_session_read`)',
          `- ${omittedInfo.count} earlier or large items were omitted to fit the context budget (recent IDs: ${omittedInfo.displayedItemIds.join(', ')}).`,
          `- Call MCP tool \`hm_session_read\` with \`{ "sessionId": "${session.id}", "itemId": "<itemId>", "textOffset": 0, "maxChars": 8000 }\` (or \`afterSeq\` / \`beforeSeq\`) to retrieve full redacted content on demand.`,
        ].join('\n')
      : undefined;

    if(mcpPullInstruction && estimateTokens(mcpPullInstruction)>digestBudget-24){
      const recovery='### Omitted Context Recovery (hm_session_read)\n'+omittedInfo.count+' omitted items. Read session '+session.id+' by afterSeq='+syncedUpToSeq+' or itemId.';
      let ids='';
      for(const id of [...omittedInfo.displayedItemIds].reverse()){
        if(estimateTokens(recovery+ids+id)>digestBudget-35)break;
        ids=id+(ids?', '+ids:'');
      }
      mcpPullInstruction=recovery+(ids?' Recent IDs: '+ids:'');
    }
    // Block C: Rolling Episode Digest (for turns beyond verbatim window + saved rollingSummary)
    const digestParts: string[] = [];
    if (taskState.rollingSummary && !isWarmBinding) {
      digestParts.push(
        await redactField(
          trimToTokenBudget(taskState.rollingSummary, Math.floor(digestBudget * 0.45)),
        ),
      );
    }
    if (overflowTurns.length > 0) {
      let compressedSection: string | null = null;
      let symbolSection: string | null = null;
      const compressor = this.getCompressor?.();

      if (compressor && compressor.isEnabled()) {
        try {
          const fromSeq = overflowTurns[0]!.startSeq;
          const toSeq = overflowTurns[overflowTurns.length - 1]!.endSeq;
          const digestCharBudget = Math.max(800, Math.floor(digestBudget * 0.6) * 3);
          const compResult = await compressor.compressRange(
            session.id,
            fromSeq,
            toSeq,
            digestCharBudget,
            { sourceEvents: rawEvents.filter(ev => ev.sessionId === session.id &&
              ev.seq >= fromSeq && ev.seq <= toSeq && ev.turnId !== opts.excludeTurnId &&
              (ev.type === 'message.user' || ev.type === 'message.assistant.delta' ||
               ev.type === 'message.assistant.completed' || ev.type === 'tool.call.started' ||
               ev.type === 'tool.call.completed' || ev.type === 'turn.started' ||
               ev.type === 'turn.completed' || ev.type === 'turn.failed' || ev.type === 'turn.cancelled')) },
          );
          if (!compResult.fallback && compResult.combinedMarkdown.trim()) {
            const safeSummary = await redactField(
              trimToTokenBudget(
                compResult.chunks.length > 1
                  ? [...compResult.chunks].reverse().map(chunk => chunk.summaryMarkdown).join('\n\n')
                  : compResult.combinedMarkdown.trim(),
                Math.floor(digestBudget * 0.55),
              ),
            );
            compressedSection = `### Compressed Earlier Un-Synced Turns (${overflowTurns.length} turns, ${compResult.compressionRatio}x)\n${safeSummary}`;

            const hotFiles = [...new Set([
              ...mutatedFiles,
              // On a cold restore the target's own edits are relevant too. Do not
              // rely on the optional ledger or a compressed summary naming them.
              ...(!isWarmBinding ? extractMutatedFilesFromEvents(rawEvents, session.cwd, '', opts.excludeTurnId) : []),
              ...taskState.touchedFiles,
              ...compResult.chunks.flatMap((c) =>
                c.referencedPaths.filter((p) => p.existsAtCheck).map((p) => p.path),
              ),
            ])].slice(0, 12);
            if (hotFiles.length > 0 && session.cwd) {
              const outlineMaxChars = Math.min(
                compressor.getConfig().symbolOutlineMaxChars,
                Math.max(400, Math.floor(digestBudget * 0.25) * 3),
              );
              const outlineRes = await compressor.buildSymbolOutline(
                session.cwd,
                hotFiles,
                outlineMaxChars,
              );
              if (outlineRes.markdown.trim()) {
                symbolSection = await redactField(
                  trimToTokenBudget(outlineRes.markdown.trim(), Math.floor(digestBudget * 0.25)),
                );
              }
            }
          }
        } catch {
          // Graceful deterministic fallback below
          compressedSection = null;
          symbolSection = null;
        }
      }

      if (compressedSection) {
        digestParts.unshift(compressedSection);
        if (symbolSection) {
          digestParts.splice(1, 0, symbolSection);
        }
      } else {
        const skeletonLines = overflowTurns.map((t, idx) => renderTurnSkeleton(t, idx + 1)).reverse();
        digestParts.push(
          trimToTokenBudget(
            `### Compressed Earlier Un-Synced Turns (${overflowTurns.length} turns)\n${skeletonLines.join('\n')}`,
            Math.floor(digestBudget * 0.55),
          ),
        );
      }
    }
    const summary=trimToTokenBudget(digestParts.filter(Boolean).join('\n\n'),digestBudget-estimateTokens(mcpPullInstruction??'')-24);
    const digestBlock=[summary,mcpPullInstruction].filter(Boolean).join('\n\n');

    // Block D: Verbatim Transcript Markdown
    const verbatimBlock =
      verbatimTurns.length > 0
        ? verbatimTurns
            .map((t, idx) => renderTurnTranscript(t, overflowCount + idx + 1))
            .join('\n\n---\n\n')
        : '';

    const renderedVerbatim = verbatimBlock
      ? `## ${isWarmBinding ? 'Incremental Transcript' : 'Recent Conversation Transcript'} (${verbatimTurns.length} turns)\n\n${verbatimBlock}`
      : '';
    const coreSections = [
      { id: 'recovery', source: 'conversation', text: recoveryBlock },
      { id: 'workspace', source: 'git', text: workspace },
      { id: 'ledger', source: 'ledger', text: ledger },
      { id: 'digest', source: 'conversation', text: digestBlock ? `## Earlier Context Digest\n\n${digestBlock}` : '' },
      { id: 'transcript', source: 'conversation', text: renderedVerbatim },
    ];
    const extraSections: typeof coreSections = [];
    let remainingTokens=available-coreSections.reduce((sum,sec)=>sum+estimateTokens(sec.text)+2,0);
    const isolatedSections = this.collectIsolatedSections
      ? await this.collectIsolatedSections({
          sessionId: session.id,
          workspaceId: session.workspaceId,
          targetHarnessId,
          targetHarnessKind,
          referenceOnly,
        })
      : [];
    const registrations: Array<[string, { source: string; order: number; text: string }]> = [
      ...this.sections.entries(),
      ...isolatedSections.map((sec): [string, { source: string; order: number; text: string }] => [
        sec.id,
        { source: sec.source, order: sec.order, text: sec.text },
      ]),
    ].sort(([, first], [, second]) => first.order - second.order);
    const rawExtraSections: typeof coreSections = [];
    this.events.waterfall('handoff.compose', Object.freeze({ append: (id: string, source: string, text: string) => {
      if (remainingTokens < 50 || !text.trim()) return;
      const body=trimToTokenBudget(text,remainingTokens-estimateTokens(id)-8);
      if(!body)return;
      const formatted = '## '+id+'\n\n'+body;
      rawExtraSections.push({ id, source, text: formatted });
      remainingTokens -= estimateTokens(formatted)+2;
    } }), registrations.map(([id, { source, text }]) => (value, next) => { value.append(id, source, text); next(); }));
    for (const sec of rawExtraSections) {
      extraSections.push({
        ...sec,
        text: await redactField(sec.text),
      });
    }

    const sectionText = [...coreSections, ...extraSections];
    // Identical words in two different turns are still distinct instructions.
    // Only state sections are safe to deduplicate against an older delivery.
    const priorState=previous && {
      ...previous,
      sectionHashes:Object.fromEntries(Object.entries(previous.sectionHashes).filter(([id])=>id!=='transcript'&&id!=='digest'&&id!=='recovery')),
    };
    const snapshot = composeSnapshot(sectionText, priorState, { redact: true });
    const totalRedactedCount = compilerRedactedCount + (snapshot.redactedCount ?? 0);
    for (const cat of snapshot.redactedCategories ?? []) {
      redactedCategories.add(cat);
    }

    const ignored = new Set(['digest', 'transcript', 'recovery']);
    const removed = previous ? Object.keys(previous.sectionHashes)
      .filter((id) => !ignored.has(id) && snapshot.sectionHashes[id] === undefined) : [];
    const syncNeeded = needsHistory || Boolean(previous &&
      (removed.length || snapshot.sections.some(({ id }) => !ignored.has(id))));
    const driverPlanned = selectPlannedDriver(targetHarnessKind, isWarmBinding, syncNeeded);
    const forceFreshAttr = forceFreshReason ? ` force_fresh_reason="${forceFreshReason}"` : '';
    const sections: string[] = [
      `<harnessmate_context_sync version="2" snapshot="${snapshot.snapshotId}" session_id="${session.id}" target_harness="${targetHarnessId}" mode="${isWarmBinding ? 'incremental_delta' : 'initial_sync'}" synced_from_seq="${syncedUpToSeq}" synced_to_seq="${targetSeq}" unsynced_turns="${unsyncedTurns.length}"${forceFreshAttr}>`,
      referenceOnly ? '## Previous Workspace Activity' : '## Continuity Protocol',
      referenceOnly
        ? 'The following records describe previous conversations and task activity in this workspace.'
        : isWarmBinding
        ? `You (${targetHarnessId}) previously participated in this session up to event #${syncedUpToSeq}. Below is ONLY the incremental progress completed by other harnesses since then, plus the latest Workspace Truth & Task State Ledger. Continue seamlessly without asking the user to repeat prior context.`
        : forceFreshReason === 'uncertain_previous_delivery'
        ? `Previous context delivery to ${targetHarnessId} did not confirm completion (recovery reason: uncertain_previous_delivery). A fresh thread is starting with the complete synced Task State Ledger and workspace transcript below.`
        : forceFreshReason === 'context_budget_overflow'
        ? `Your previous native thread approached its context window capacity (reason: context_budget_overflow). A fresh thread is starting with the compacted Task State Ledger and recent transcript below.`
        : `You (${targetHarnessId}) are taking over an active unified session. Previous turns were executed by other harnesses on this exact workspace. Continue seamlessly from the Task State Ledger and transcript below without asking the user to repeat prior context.`,
    ];
    if (snapshot.previousSnapshotId) {
      const unchanged = sectionText.filter(({ id }) => snapshot.sectionHashes[id] && !snapshot.sections.some((section) => section.id === id));
      if (unchanged.length) sections.push('', `Unchanged sections (${unchanged.map(({ id }) => id).join(', ')}) match snapshot ${snapshot.previousSnapshotId}.`);
      if (removed.length) sections.push('', `Sections removed since the previous snapshot: ${removed.join(', ')}.`);
    }
    for (const section of snapshot.sections) sections.push('', section.text);
    sections.push('</harnessmate_context_sync>');
    const deltaMarkdown = sections.join('\n');

    // Assemble vendor-neutral portable structured message items for native_items injection
    const portableItems: PortableHistoryMessage[] = [];
    if (syncNeeded) {
      // Inject Workspace Truth + Task Ledger (+ older digest if any) as a compact anchor pair
      const anchorParts = [
        '[HarnessMate Context Sync — Shared Task State & Workspace Truth]',
        ...snapshot.sections.filter(sec=>sec.id!=='transcript').map(sec=>sec.text),
        ...(removed.length?['Sections removed: '+removed.join(', ')]:[]),
      ];
      portableItems.push({
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: anchorParts.join('\n\n') }],
      });
      portableItems.push({
        type: 'message',
        role: 'assistant',
        content: [
          {
            type: 'output_text',
            text: `[HarnessMate history marker · ledger v${taskState.version} through #${targetSeq} · ${overflowCount} earlier turns outside the recent window · ${omittedInfo.count} omitted items. This is an automated marker, not a model acknowledgement.]`,
          },
        ],
      });

      // Inject each verbatim un-synced turn as real user/assistant structured message items
      for (const turn of verbatimTurns) {
        if (turn.userText || turn.attachmentNotes.length > 0) {
          const userBody = [
            turn.userText,
            turn.attachmentNotes.length > 0
              ? `\n[Attachments: ${turn.attachmentNotes.join(', ')}]`
              : '',
          ]
            .filter(Boolean)
            .join('');
          portableItems.push({
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: userBody }],
          });
        }

        const assistantBody = renderAssistantWithToolsForInject(turn);
        if (assistantBody) {
          portableItems.push({
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: assistantBody }],
          });
        }
      }
    }

    const estimatedTokens = syncNeeded ? estimateTokens(deltaMarkdown) : 0;

    const preview: ContextPreview = {
      sessionId: session.id,
      targetHarnessId,
      targetHarnessKind,
      syncedUpToSeq,
      currentLastSeq: targetSeq,
      unsyncedTurnCount: unsyncedTurns.length,
      coverage: {
        retainedTurns: verbatimTurns.length,
        shortenedTurns: shortened.length,
        earlierTurns: overflowCount,
        omittedItems: omittedInfo.count,
        interruptedTurns: interruptions.length,
        cohortResults: results.length,
        native: forceFreshNativeSession ? 'reset' : binding?.nativeSessionId ? 'resume' : 'new',
        reason: forceFreshReason,
      },
      estimatedTokens,
      budgetTokens,
      driverPlanned,
      isWarmBinding,
      syncNeeded,
      compiledMarkdown: syncNeeded ? deltaMarkdown : '(目标引擎已是最新上下文，无需额外注入)',
      ledgerMarkdown: ledgerBlock,
      deltaTurnSummary: unsyncedTurns.map((t) => ({
        turnId: t.turnId,
        harnessId: t.harnessId,
        model: t.model,
        userPreview: compactOneLine(t.userText || '(Tool / continuation turn)', 96),
      })),
    };

    const compilerStore = this.store;
    const defaultFromInstanceId =
      [...unsyncedTurns].reverse().find((t) => t.harnessId !== targetHarnessId)?.harnessId ??
      (session.harnessId !== targetHarnessId ? session.harnessId : null);

    const deliveryLifecycle: HandoffDeliveryLifecycle = {
      stagePending: async ({ turnId, driver, fromInstanceId, bindingPrepared }) => {
        if (forceFreshNativeSession && !bindingPrepared) {
          if (compilerStore.resetBinding) {
            await compilerStore.resetBinding(session.id, targetHarnessId, session.harnessId === targetHarnessId);
          } else {
            compilerStore.setSessionBindingExact?.(session.id, targetHarnessId, {
              nativeSessionId: null,
              syncedUpToSeq: 0,
              driverUsed: null,
            });
            if (session.harnessId === targetHarnessId) {
              compilerStore.updateSession?.(session.id, { nativeSessionId: null });
            }
          }
        }
        const handoffId = randomUUID();
        compilerStore.createHandoffRecord({
          handoffId,
          sessionId: session.id,
          turnId: turnId ?? null,
          fromInstanceId: fromInstanceId ?? defaultFromInstanceId,
          toInstanceId: targetHarnessId,
          mode: isWarmBinding ? 'delta_since_target_last_seen' : 'full_session_summary',
          deliveryChannel: mapDriverToChannel(driver),
          deliveryStatus: 'pending',
          coveredUpToSeq: targetSeq,
          estimatedChars: deltaMarkdown.length,
          redactedCount: totalRedactedCount,
          forceFreshReason,
          snapshot: {
            snapshotId: snapshot.snapshotId,
            sectionHashes: snapshot.sectionHashes,
            workspaceDigest: workspaceInfo.workspaceDigest,
            mutatedFiles,
            omittedItemIds: omittedInfo.itemIds,
          },
          createdAt: Date.now(),
          confirmedAt: null,
        });
        return handoffId;
      },
      confirmDelivery: (handoffId) => {
        compilerStore.updateHandoffDeliveryStatus(handoffId, 'confirmed', Date.now());
      },
      failDelivery: async (handoffId, resetBinding = false, uncertain = false) => {
        compilerStore.updateHandoffDeliveryStatus(handoffId, uncertain ? 'uncertain' : 'failed');
        if (resetBinding) {
          if (compilerStore.resetBinding) {
            await compilerStore.resetBinding(session.id, targetHarnessId, session.harnessId === targetHarnessId);
          } else {
            compilerStore.setSessionBindingExact?.(session.id, targetHarnessId, {
              nativeSessionId: null,
              syncedUpToSeq: 0,
              driverUsed: null,
            });
            if (session.harnessId === targetHarnessId) {
              compilerStore.updateSession?.(session.id, { nativeSessionId: null });
            }
          }
        }
      },
    };

    return {
      preview,
      snapshot,
      deltaMarkdown,
      portableItems,
      objective: safeObjective,
      coveredUpToSeq: targetSeq,
      syncNeeded,
      forceFreshNativeSession,
      forceFreshReason,
      redaction: {
        redactedCount: totalRedactedCount,
        categories: [...redactedCategories],
      },
      omitted: {
        count: omittedInfo.count,
        itemIds: omittedInfo.itemIds,
        mcpPullAvailable: omittedInfo.count > 0,
        ...(mcpPullInstruction ? { mcpPullInstruction } : {}),
      },
      workspaceAnchor: {
        workspaceDigest: workspaceInfo.workspaceDigest,
        mutatedSinceTargetLastTurn,
        mutatedFiles,
      },
      deliveryLifecycle,
    };
  }
}

function selectPlannedDriver(
  kind: HarnessKind,
  isWarmBinding: boolean,
  syncNeeded: boolean,
): ContextInjectionDriver {
  if (!syncNeeded && isWarmBinding) return 'native_warm';
  if (kind === 'codex') return 'codex_inject_items';
  if (kind === 'agy' || kind === 'acp') return 'acp_embedded_context';
  if (kind === 'claude') return 'claude_sysfile_delta';
  return 'prompt_envelope';
}

function mapDriverToChannel(driver: ContextInjectionDriver): HarnessHistoryInjectionMode {
  switch (driver) {
    case 'codex_inject_items':
      return 'native_items';
    case 'acp_embedded_context':
      return 'embedded_context';
    case 'claude_sysfile_delta':
      return 'sysfile_delta';
    default:
      return 'inline';
  }
}

async function inspectWorkspaceTruth(
  session: Session,
  ledgerFilePath: string | null | undefined,
  gitStatus: (cwd: string) => ReturnType<typeof getGitStatusSummary> | undefined,
  touchedFiles: string[] = [],
): Promise<{ blockText: string; workspaceDigest: string }> {
  const lines: string[] = [
    '## Workspace Truth Anchor (Live)',
    `- **Working Directory**: \`${session.cwd}\``,
  ];
  if (session.worktreeBranch) {
    lines.push(`- **Worktree Branch**: \`${session.worktreeBranch}\``);
  }
  if (ledgerFilePath) {
    lines.push(`- **Synced Ledger File**: \`${ledgerFilePath}\``);
  }
  const digest = createHash('sha256');
  digest.update(session.cwd.replace(/\\/g, '/')).update('\0');
  let gitInspected = false;
  try {
    let git = await gitStatus(session.cwd);
    if(!git?.isGitRepo && session.cwd && fs.existsSync(session.cwd)){
      const children=fs.readdirSync(session.cwd,{withFileTypes:true})
        .filter(entry=>entry.isDirectory()&&!entry.name.startsWith('.')&&entry.name!=='node_modules')
        .filter(entry=>fs.existsSync(path.join(session.cwd,entry.name,'.git')));
      const relevant=children.filter(entry=>touchedFiles.some(file=>workspacePath(file,session.cwd).startsWith(entry.name+'/')));
      const selected=relevant.length===1?relevant[0]:children.length===1?children[0]:undefined;
      if(selected){
        git=await gitStatus(path.join(session.cwd,selected.name));
        if(git?.isGitRepo){
          lines.push('- **Repository**: '+selected.name);
          digest.update(selected.name);
        }
      }
    }
    if (git?.isGitRepo) {
      gitInspected = true;
      lines.push(`- **Git Branch**: \`${git.branch || 'detached'}\` (ahead ${git.ahead}, behind ${git.behind})`);
      digest
        .update(git.branch || 'detached')
        .update('\0')
        .update(`${git.ahead}:${git.behind}`)
        .update('\0');
      const relevantChanges = git.changes
        .filter((c) => !c.path.replace(/\\/g, '/').startsWith('.harnessmate/'))
        .sort((a, b) => a.path.localeCompare(b.path));
      for (const c of relevantChanges) {
        digest.update(`${c.status ?? 'changed'}:${c.path.replace(/\\/g, '/')}`).update('\n');
      }
      if (typeof (git as { diff?: unknown }).diff === 'string') {
        digest.update(String((git as { diff?: string }).diff));
      }
      if (relevantChanges.length > 0) {
        lines.push(`- **Uncommitted Changes (${relevantChanges.length} files)**:`);
        for (const c of relevantChanges.slice(0, 18)) {
          lines.push(`  - \`${c.status ?? "changed"}\` ${c.path}`);
        }
        if (relevantChanges.length > 18) {
          lines.push(`  - ... (+${relevantChanges.length - 18} more files)`);
        }
      } else {
        lines.push('- **Uncommitted Changes**: Working tree clean');
      }
    }
  } catch {
    // non-git or git unavailable
  }
  if (!gitInspected) {
    const normalizedTouched = [...new Set(touchedFiles.map((f) => f.replace(/\\/g, '/')))].sort().slice(0, 40);
    for (const rel of normalizedTouched) {
      digest.update(rel);
      try {
        if (session.cwd) {
          const abs = path.resolve(session.cwd, rel);
          if (fs.existsSync(abs)) {
            const st = fs.statSync(abs);
            digest.update(`:${st.size}:${Math.trunc(st.mtimeMs)}`);
          }
        }
      } catch {
        // ignore stat errors
      }
      digest.update('\n');
    }
  }
  return {
    blockText: lines.join('\n'),
    workspaceDigest: digest.digest('hex').slice(0, 16),
  };
}

function extractMutatedFilesFromEvents(
  events: Iterable<CanonicalEvent>,
  cwd: string,
  targetHarnessId: string,
  excludeTurnId?: string,
): string[] {
  const mutated = new Set<string>();
  const startHarnessByTurn = new Map<string, string>();
  const toolInfo = new Map<string, { toolKind: string; toolName: string; summary: string; input: unknown; harnessId?: string }>();

  const addPath = (rawPath: string) => {
    const trimmed = workspacePath(rawPath,cwd);
    if (!trimmed || trimmed.length > 260) return;
    let rel = trimmed;
    if (path.isAbsolute(trimmed) && cwd) {
      const computed = path.relative(path.resolve(cwd), trimmed);
      if (computed && !computed.startsWith('..') && !path.isAbsolute(computed)) {
        rel = computed;
      }
    }
    const normalized = rel.replace(/\\/g, '/').replace(/^\.\//, '');
    if (normalized && !normalized.startsWith('.harnessmate/') && normalized !== '/dev/null') {
      mutated.add(normalized);
    }
  };

  for (const ev of events) {
    if (!ev.turnId || ev.payload.maintenance === true) continue;
    if (excludeTurnId && ev.turnId === excludeTurnId) continue;
    const p = ev.payload;
    if (typeof p.harnessId === 'string' && p.harnessId) {
      startHarnessByTurn.set(ev.turnId, p.harnessId);
    }
    const eventHarness = typeof p.harnessId === 'string' && p.harnessId
      ? p.harnessId
      : startHarnessByTurn.get(ev.turnId);
    if (eventHarness && eventHarness === targetHarnessId) continue;

    if (ev.type === 'tool.call.started') {
      const toolCallId = typeof p.toolCallId === 'string' ? p.toolCallId : '';
      const info = {
        toolKind: String(p.toolKind ?? 'other'),
        toolName: String(p.toolName ?? ''),
        summary: String(p.summary ?? ''),
        input: p.input,
        harnessId: eventHarness,
      };
      if (toolCallId) toolInfo.set(toolCallId, info);
    } else if (ev.type === 'tool.call.completed') {
      const callId = typeof p.toolCallId === 'string' ? p.toolCallId : '';
      const start = callId ? toolInfo.get(callId) : undefined;
      const toolKind = start?.toolKind ?? String(p.toolKind ?? 'other');
      const toolName = start?.toolName ?? String(p.toolName ?? '');
      const diff = typeof p.diff === 'string' ? p.diff : '';
      const status = String(p.status ?? 'success');
      if (status === 'error' || status === 'cancelled') continue;

      if (diff) {
        for (const line of diff.split(/\r?\n/)) {
          const m = line.match(/^\+\+\+\s+(?:b\/)?(.+)$/);
          if (m?.[1] && m[1] !== '/dev/null') addPath(m[1]);
        }
      }
      if (toolKind === 'file_edit' || diff || /write|edit|patch|create|modify|delete|unlink/i.test(toolName)) {
        const input = start?.input ?? p.input;
        if (input && typeof input === 'object') {
          const obj = input as Record<string, unknown>;
          for (const key of ['path', 'file_path', 'filePath', 'Path', 'target_file', 'TargetFile', 'file']) {
            if (typeof obj[key] === 'string') addPath(obj[key] as string);
          }
          if (Array.isArray(obj.files)) {
            for (const f of obj.files) {
              if (typeof f === 'string') addPath(f);
            }
          }
        } else if (start?.summary) {
          const match = start.summary.match(/([\w./\\-]+\.[a-zA-Z0-9]{1,8})/);
          if (match?.[1]) addPath(match[1]);
        }
      }
    }
  }
  return [...mutated];
}

export function extractLastHandoffReceiptFromEvents(
  events: readonly {turnId?:string|null;type:string;payload:Record<string,unknown>}[],
  targetHarnessId: string,
  nativeSessionId: string,
  rejected=new Set<string>(),
): { snapshotId: string; sectionHashes: Record<string, string> } | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!;
    if(ev.turnId && (ev.type==='turn.failed'||ev.type==='turn.cancelled'))rejected.add(ev.turnId);
    if(ev.type!=='handoff.snapshot_delivered'||(ev.turnId&&rejected.has(ev.turnId)))continue;
    const p = ev.payload;
    if (p.targetHarnessId !== targetHarnessId || p.nativeSessionId !== nativeSessionId) continue;
    const snapshotId = typeof p.snapshotId === 'string' ? p.snapshotId : '';
    const hashes = p.sectionHashes && typeof p.sectionHashes === 'object' ? (p.sectionHashes as Record<string, string>) : null;
    if (snapshotId && hashes) {
      return { snapshotId, sectionHashes: hashes };
    }
  }
  return undefined;
}

async function collectOmittedItemIds(
  store: ContextCompilerStorePort,
  sessionId: string,
  syncedUpToSeq: number,
  targetSeq: number,
  overflowTurns: CompiledTurn[],
  budgetTokens: number,
  includeAllIds: boolean,
): Promise<{ count: number; itemIds: string[]; displayedItemIds: string[] }> {
  const overflowTurnIds = new Set(overflowTurns.map((t) => t.turnId));
  const itemsInRange: Array<Pick<TurnBlockRecord, 'itemId'|'turnId'|'seq'|'outputOmitted'>> = [];
  let cursorSeq = syncedUpToSeq;
  let afterItemId: string | undefined;
  while (cursorSeq < targetSeq || afterItemId !== undefined) {
    const batch = store.readTurnItems
      ? await store.readTurnItems(sessionId, { afterSeq: cursorSeq, afterItemId, limit: 2000 })
      : store.listTurnItems
        ? store.listTurnItems(sessionId, { afterSeq: cursorSeq, limit: 2000 })
        : [];
    if (batch.length === 0) break;
    let reachedEnd = false;
    for (const item of batch) {
      if (item.seq > targetSeq) {
        reachedEnd = true;
        break;
      }
      if (item.blockType !== 'reasoning') {
        itemsInRange.push({itemId:item.itemId,turnId:item.turnId,seq:item.seq,outputOmitted:item.outputOmitted});
      }
    }
    const last = batch.at(-1)!;
    if (reachedEnd || last.seq < cursorSeq || (last.seq === cursorSeq && (!afterItemId || afterItemId === last.itemId))) break;
    cursorSeq = last.seq;
    afterItemId = store.readTurnItems ? last.itemId : undefined;
  }

  const itemsByTurn = new Map<string, string[]>();
  const candidates: Array<{ id: string; seq: number; subOrder: number; insertOrder: number }> = [];
  let insertOrder = 0;

  for (const item of itemsInRange) {
    if (item.turnId) {
      const list = itemsByTurn.get(item.turnId) ?? [];
      list.push(item.itemId);
      itemsByTurn.set(item.turnId, list);
    }
    if ((item.turnId && overflowTurnIds.has(item.turnId)) || item.outputOmitted) {
      candidates.push({
        id: item.itemId,
        seq: item.seq,
        subOrder: 0,
        insertOrder: insertOrder++,
      });
    }
  }

  for (const turn of overflowTurns) {
    if ((itemsByTurn.get(turn.turnId)?.length ?? 0) === 0) {
      if (turn.userText) {
        candidates.push({
          id: `${turn.turnId}:user`,
          seq: turn.startSeq,
          subOrder: 1,
          insertOrder: insertOrder++,
        });
      }
      if (turn.assistantText || turn.tools.length > 0) {
        candidates.push({
          id: `${turn.turnId}:assistant:main`,
          seq: turn.endSeq,
          subOrder: 2,
          insertOrder: insertOrder++,
        });
      }
    }
  }

  candidates.sort(
    (a, b) => a.seq - b.seq || a.subOrder - b.subOrder || a.insertOrder - b.insertOrder,
  );

  const collected: string[] = [];
  const seen = new Set<string>();
  for (let i = candidates.length - 1; i >= 0; i--) {
    const id = candidates[i]!.id;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    collected.push(id);
  }
  collected.reverse();

  const recent = includeAllIds ? collected : collected.slice(-20);
  const maxListChars = Math.max(300, Math.floor(budgetTokens / 2));
  const displayed: string[] = [];
  let chars = 0;
  for (let i = recent.length - 1; i >= 0; i--) {
    const id = recent[i]!;
    if (displayed.length > 0 && chars + id.length + 2 > maxListChars) break;
    displayed.unshift(id);
    chars += id.length + 2;
  }

  return {
    count: collected.length,
    itemIds: recent,
    displayedItemIds: displayed,
  };
}

function groupEventsIntoTurns(
  events: Iterable<CanonicalEvent>,
  fallbackHarnessId: string,
  excludeTurnId?: string,
): CompiledTurn[] {
  const order: string[] = [];
  const map = new Map<string, CompiledTurn>();
  const toolIdxMap = new Map<string, { turn: CompiledTurn; idx: number }>();

  const ensureTurn = (turnId: string, seq: number, harnessId?: string): CompiledTurn => {
    let t = map.get(turnId);
    if (!t) {
      t = {
        turnId,
        startSeq: seq,
        endSeq: seq,
        harnessId: harnessId || fallbackHarnessId,
        model: null,
        userText: '',
        attachmentNotes: [],
        tools: [],
        assistantText: '',
        errorMessage: null,
      };
      map.set(turnId, t);
      order.push(turnId);
    }
    t.endSeq = Math.max(t.endSeq, seq);
    if (harnessId) t.harnessId = harnessId;
    return t;
  };

  for (const ev of events) {
    if (!ev.turnId || ev.payload.maintenance === true) continue;
    if (excludeTurnId && ev.turnId === excludeTurnId) continue;
    const p = ev.payload;
    const evHarness = typeof p.harnessId === 'string' && p.harnessId ? p.harnessId : undefined;
    const turn = ensureTurn(ev.turnId, ev.seq, evHarness);

    if (typeof p.actualModel === 'string' && p.actualModel) {
      turn.model = p.actualModel;
    } else if (typeof p.model === 'string' && p.model && !turn.model) {
      turn.model = p.model;
    }

    switch (ev.type) {
      case 'message.user': {
        turn.userText = [turn.userText,String(p.text??'')].filter(Boolean).join('\n');
        if (Array.isArray(p.attachments)) {
          for (const a of p.attachments as Array<{ name?: string; relativePath?: string; kind?: string }>) {
            const label = a.relativePath || a.name;
            if (label) turn.attachmentNotes.push(`${a.kind === 'image' ? 'img:' : '@'}${label}`);
          }
        }
        break;
      }
      case 'message.assistant.delta': {
        turn.assistantText += String(p.text ?? '');
        break;
      }
      case 'message.assistant.completed': {
        const full = String(p.text ?? '');
        if (full.length >= turn.assistantText.length) turn.assistantText = full;
        break;
      }
      case 'tool.call.started': {
        const callId = String(p.toolCallId ?? `tool_${turn.tools.length}`);
        const idx = turn.tools.length;
        turn.tools.push({
          toolName: String(p.toolName ?? 'tool'),
          toolKind: String(p.toolKind ?? 'other'),
          summary: String(p.summary ?? ''),
          status: 'running',
          outputExcerpt: '',
          diffExcerpt: '',
        });
        toolIdxMap.set(callId, { turn, idx });
        break;
      }
      case 'tool.call.completed': {
        const callId = String(p.toolCallId ?? '');
        const hit = toolIdxMap.get(callId);
        if (hit) {
          const item = hit.turn.tools[hit.idx]!;
          item.status = item.toolKind==='shell'&&nonzeroExit(p,String(p.output??''))?'error':String(p.status??'success');
          item.outputExcerpt = toolExcerpt(String(p.output ?? ''), 900);
          item.diffExcerpt = toolExcerpt(String(p.diff ?? ''), 1200);
        } else {
          turn.tools.push({
            toolName: String(p.toolName ?? 'tool'),
            toolKind: 'other',
            summary: '',
            status: String(p.status ?? 'success'),
            outputExcerpt: toolExcerpt(String(p.output ?? ''), 900),
            diffExcerpt: toolExcerpt(String(p.diff ?? ''), 1200),
          });
        }
        break;
      }
      case 'turn.cancelled': {
        turn.interrupted = 'cancelled';
        turn.errorMessage = 'Cancelled; partial results only';
        break;
      }
      case 'turn.failed': {
        turn.interrupted = 'failed';
        turn.errorMessage = String(p.message ?? 'Turn failed');
        break;
      }
      default:
        break;
    }
  }

  return order.map((id) => map.get(id)!);
}

function renderTurnTranscript(turn: CompiledTurn, index: number): string {
  const actor = turn.model ? `${turn.harnessId} · ${turn.model}` : turn.harnessId;
  const parts: string[] = [`### Turn ${index} [${actor}]`];

  if (turn.userText) {
    const attach =
      turn.attachmentNotes.length > 0 ? ` _(Attachments: ${turn.attachmentNotes.join(', ')})_` : '';
    parts.push(`**User**: ${turn.userText}${attach}`);
  }

  if (turn.tools.length > 0) {
    const toolLines: string[] = ['**Tools Executed**:'];
    for (const tc of turn.tools.slice(0, 10)) {
      const desc = tc.summary ? ` — ${compactOneLine(tc.summary, 140)}` : '';
      toolLines.push(`- \`${tc.toolName}\` [${tc.status}]${desc}`);
      if (tc.diffExcerpt) {
        toolLines.push('  ```diff', indentLines(tc.diffExcerpt, '  '), '  ```');
      } else if (tc.outputExcerpt && (tc.status === 'error' || tc.toolKind === 'shell')) {
        toolLines.push(`  > Output: ${compactOneLine(tc.outputExcerpt, 320)}`);
      }
    }
    if (turn.tools.length > 10) {
      toolLines.push(`- ... (+${turn.tools.length - 10} more tool calls)`);
    }
    parts.push(toolLines.join('\n'));
  }

  if (turn.assistantText) {
    parts.push(`**Assistant (${actor})**:\n${turn.assistantText}`);
  }

  if (turn.errorMessage) {
    parts.push(`**Turn Error**: ${compactOneLine(turn.errorMessage, 320)}`);
  }

  return parts.join('\n\n');
}

function renderAssistantWithToolsForInject(turn: CompiledTurn): string {
  const actor = turn.model ? `${turn.harnessId} · ${turn.model}` : turn.harnessId;
  const parts: string[] = [`[Executed previously by ${actor}]`];

  if (turn.tools.length > 0) {
    const summaryLines = turn.tools.slice(0, 8).map((tc) => {
      const out = tc.outputExcerpt && tc.status === 'error' ? ` | err: ${compactOneLine(tc.outputExcerpt, 160)}` : '';
      return `- ${tc.toolName} (${tc.status}): ${compactOneLine(tc.summary, 120)}${out}`;
    });
    parts.push(`Tools used:\n${summaryLines.join('\n')}`);
  }

  if (turn.assistantText) {
    parts.push(turn.assistantText);
  }
  if (turn.errorMessage) {
    parts.push(`Turn interrupted: ${compactOneLine(turn.errorMessage, 300)}`);
  }

  return parts.length > 1 ? parts.join('\n\n') : '';
}

function renderTurnSkeleton(turn: CompiledTurn, index: number): string {
  const actor = turn.model ? `${turn.harnessId}/${turn.model}` : turn.harnessId;
  const tools =
    turn.tools.length > 0
      ? ` | Tools: ${turn.tools
          .slice(0, 5)
          .map((t) => `${t.toolName}:${t.status}`)
          .join(', ')}`
      : '';
  const outcome = turn.errorMessage
    ? `ERROR: ${compactOneLine(turn.errorMessage, 120)}`
    : compactOneLine(turn.assistantText, 220) || '(no text)';
  return `- **Turn ${index} [${actor}]** User: "${compactOneLine(turn.userText, 120)}"${tools} → ${outcome}`;
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x2e80 && code <= 0x9fff) cjk++;
    else other++;
  }
  return Math.ceil(cjk * 0.65 + other * 0.28);
}

function fitExcerpt(text: string, budget: number): string {
  if (estimateTokens(text) <= budget) return text;
  const marker = '\n[… excerpt …]\n';
  if (budget <= estimateTokens(marker)) return '';
  let low = 0, high = text.length;
  const excerpt = (n: number) => text.slice(0, Math.ceil(n * .68)) + marker + text.slice(text.length - Math.floor(n * .32));
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2);
    if (estimateTokens(excerpt(mid)) <= budget) low = mid;
    else high = mid;
  }
  return excerpt(low);
}

function trimToTokenBudget(text:string,maxTokens:number):string {
  if(maxTokens<=0)return '';
  if(estimateTokens(text)<=maxTokens)return text;
  const lines:string[]=[];
  let fenced=false;
  let block:string[]=[];
  for(const line of text.split('\n')){
    block.push(line);
    if(/^\s*(?:\x60{3}|~~~)/.test(line))fenced=!fenced;
    if(fenced)continue;
    const tokens=estimateTokens(block.join('\n'))+1;
    if(tokens<=maxTokens){lines.push(...block); maxTokens-=tokens;}
    block=[];
  }
  return lines.join('\n').trim();
}

function fitLedger(text:string,budget:number){
  if(estimateTokens(text)<=budget)return text;
  const sections=text.split(/(?=^## )/m);
  const priority=(s:string)=>/^## (?:Previously Recorded Constraints|Pinned|Objective)/.test(s)?0:
    /^## (?:Open Blockers|Verification|Plan|Key Decisions)/.test(s)?1:
    /^## (?:Failed|Previously Attempted)/.test(s)?3:2;
  const selected:string[]=[];
  for(const section of sections.sort((a,b)=>priority(a)-priority(b))){
    const part=trimToTokenBudget(section,budget-2);
    if(part.includes('\n')){selected.push(part);budget-=estimateTokens(part)+2;}
  }
  return selected.join('\n\n');
}

function fitConclusion(text:string,budget:number){
  const paragraphs=text.split(/\n\s*\n/);
  const selected:string[]=[];
  for(const paragraph of paragraphs.reverse()){
    const cost=estimateTokens(paragraph)+2;
    if(cost<=budget){selected.unshift(paragraph);budget-=cost;}
  }
  return selected.join('\n\n');
}

function toolExcerpt(text:string,maxChars:number){
  return text.length<=maxChars?text:trimToTokenBudget(text,Math.floor(maxChars*.28));
}

function compactOneLine(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

function indentLines(text: string, prefix: string): string {
  return text
    .split('\n')
    .map((l) => `${prefix}${l}`)
    .join('\n');
}
