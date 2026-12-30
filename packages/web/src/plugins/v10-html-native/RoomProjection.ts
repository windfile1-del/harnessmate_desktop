import type { CanonicalEvent } from '@harnessmate/protocol';

export interface Step {
  id: string; title: string; icon: string; state: 'ok' | 'running' | 'wait' | 'blocking';
  detail: string; input?:string; output?:string; diff?:string; command?:string; clipped?:boolean;
  started?:number; duration?:number; outcome?:string; path?: string; gitReview?: boolean; requestId?: string;
}
export interface Message {
  id: string; key?:string; interim?:boolean; streaming?:boolean; engine?: string; at: number; seq?: number; text: string; kind: 'user' | 'assistant' | 'event'; files?: string[];
}
export interface Run {
  turnId?:string; id: string; engine?: string; at: number; seq?: number; steps: Step[];
  state: 'ready' | 'running' | 'waiting' | 'failed' | 'cancelled';
}
export type TimelineRecord = Message | (Run & { kind: 'run' });

export type ChronologicalTimelineEntry<TBlock extends { seq?: number; createdAt?: number } = { seq?: number; createdAt?: number }> =
  | { kind: 'row'; row: TimelineRecord; index: number }
  | { kind: 'rich'; item: TBlock };

export function interleaveTimelineWithRichBlocks<TBlock extends { seq?: number; createdAt?: number }>(
  rows: readonly TimelineRecord[],
  richItems: readonly TBlock[],
): ChronologicalTimelineEntry<TBlock>[] {
  if (richItems.length === 0) {
    return rows.map((row, index) => ({ kind: 'row', row, index }));
  }
  if (rows.length === 0) {
    return richItems.map((item) => ({ kind: 'rich', item }));
  }
  const sortedRich = [...richItems].sort((a, b) => {
    const aSeq = typeof a.seq === 'number' && Number.isFinite(a.seq) && a.seq > 0 ? a.seq : Number.MAX_SAFE_INTEGER;
    const bSeq = typeof b.seq === 'number' && Number.isFinite(b.seq) && b.seq > 0 ? b.seq : Number.MAX_SAFE_INTEGER;
    if (aSeq !== bSeq) return aSeq - bSeq;
    return (a.createdAt ?? 0) - (b.createdAt ?? 0);
  });
  const out: ChronologicalTimelineEntry<TBlock>[] = [];
  let richIdx = 0;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    const rowSeq = row.seq;
    if (typeof rowSeq === 'number' && Number.isFinite(rowSeq)) {
      while (richIdx < sortedRich.length) {
        const item = sortedRich[richIdx]!;
        const itemSeq = item.seq;
        if (typeof itemSeq === 'number' && Number.isFinite(itemSeq) && itemSeq > 0 && itemSeq < rowSeq) {
          out.push({ kind: 'rich', item });
          richIdx += 1;
        } else {
          break;
        }
      }
    }
    out.push({ kind: 'row', row, index: i });
  }
  while (richIdx < sortedRich.length) {
    out.push({ kind: 'rich', item: sortedRich[richIdx]! });
    richIdx += 1;
  }
  return out;
}
const str = (x: unknown) => typeof x === 'string' ? x : '';
const record = (x: unknown): Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x) ? x as Record<string, unknown> : {};
const pathPart = (x: unknown) => {
  // This is a routing hint only; the daemon still resolves and authorizes the diff inside the session cwd.
  if (typeof x !== 'string' || !x.trim() || x.length > 4096 || /^\s*[\\/]/.test(x) || /[:\u0000-\u001f\u007f]/.test(x)) return undefined;
  const parts=x.replace(/\\/g,'/').replace(/^\.\//,'').split('/');
  if(parts.some(part=>!part.trim()||part==='.'||part==='..'||/^\.\.?\s+$/.test(part)))return undefined;
  return parts.join('/');
};
const readPath = (value:unknown,cwd?:string) => {
  const relative=pathPart(value);
  if(relative||typeof value!=='string'||!cwd)return relative;
  // Real Claude Read often reports an absolute path. Only turn a syntactic descendant
  // of the current session cwd into a relative path; the daemon remains the authority.
  const windows=/^(?:[a-z]:[\\/]|\\\\)/i.test(cwd);
  if(windows){
    const normalizedVal=value.replace(/^\/([a-z]:[\\/])/i,'$1');
    if(!/^(?:[a-z]:[\\/]|\\\\)/i.test(normalizedVal))return undefined;
    const base=cwd.replace(/\\/g,'/').replace(/\/+$/,'')+'/';
    const actual=normalizedVal.replace(/\\/g,'/');
    return actual.toLowerCase().startsWith(base.toLowerCase())?pathPart(actual.slice(base.length)):undefined;
  }
  if(!cwd.startsWith('/')||!value.startsWith('/')||value.includes('\\'))return undefined;
  const base=cwd.replace(/\/+$/,'')+'/';
  return value.startsWith(base)?pathPart(value.slice(base.length)):undefined;
};
const toolFile=(kind:string,name:string,input:Record<string,unknown>,cwd?:string):Pick<Step,'path'|'gitReview'>=>{
  const edit=kind==='file_edit'||name==='FileChange'||input.type==='fileChange';
  if(edit&&('changes' in input||input.type==='fileChange'||name==='FileChange')){
    // Native fileChange has one change per file. Do not pick one blindly out of multi-file output
    // or fall back to an unrelated top-level hint when native payload is incomplete.
    const changes=input.changes;
    const path=Array.isArray(changes)&&changes.length===1?pathPart(record(changes[0]).path):undefined;
    return path?{path}:{gitReview:true};
  }
  const rawCandidate =
    input.relativePath ?? input.file_path ?? input.path ?? input.filePath ??
    input.TargetFile ?? input.AbsolutePath ?? input.Path ?? input.FilePath ??
    (/^File\s+(.+)$/i.exec(name)?.[1]);
  const path=kind==='file_read'||edit
    ?readPath(rawCandidate,cwd)
    :pathPart(input.relativePath)||pathPart(input.path)||pathPart(input.filePath)||pathPart(input.Path)||pathPart(input.TargetFile);
  return path?{path}:edit?{gitReview:true}:{};
};
const info = (kind: string) => /shell|command/.test(kind) ? 'terminal' : /write|edit/.test(kind) ? 'git' : /read|file/.test(kind) ? 'paper' : /search|grep/.test(kind) ? 'search' : 'nodes';
const formatStructuredOutput = (obj: Record<string, unknown>): string | null => {
  const textField =
    typeof obj.output === 'string'
      ? obj.output
      : typeof obj.stdout === 'string'
        ? obj.stdout
        : null;
  if (textField === null) return null;
  const stderr = typeof obj.stderr === 'string' && obj.stderr.trim() ? obj.stderr : '';
  const exit =
    typeof obj.exit_code === 'number'
      ? obj.exit_code
      : typeof obj.exitCode === 'number'
        ? obj.exitCode
        : undefined;
  const parts = [textField, stderr].filter((part) => part.length > 0);
  if (exit !== undefined) parts.push(`[exit_code: ${exit}]`);
  return parts.join('\n').slice(0, 16000);
};
const preview = (x: unknown) => {
  if (typeof x === 'string') {
    const trimmed = x.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const formatted = formatStructuredOutput(parsed as Record<string, unknown>);
          if (formatted !== null) return formatted;
        }
      } catch {
        // Keep raw string when not JSON
      }
    }
    return x.slice(0, 16000);
  }
  if (x === undefined || x === null) return '';
  if (typeof x === 'object' && !Array.isArray(x)) {
    const formatted = formatStructuredOutput(x as Record<string, unknown>);
    if (formatted !== null) return formatted;
  }
  // Cap all presentation text; paths and arguments are plain text, never HTML.
  return JSON.stringify(x, null, 2)?.slice(0, 16000) ?? '';
};

export interface LiveToolActivity {
  startSeq?: number;
  toolCallId: string;
  stepId: string;
  title: string;
  toolKind: string;
  kindLabel: string;
  icon: Step['icon'];
  command?: string;
  path?: string;
  startedAt: number;
  lastUpdatedAt: number;
  outputPreview?: string;
  statusLabel?: string;
  synthetic?: boolean;
}

export interface LiveTurnActivity {
  turnId?: string;
  phase: 'starting' | 'thinking' | 'tool' | 'responding' | 'waiting';
  thinkingText: string;
  activeToolTitle?: string;
  activeTools: LiveToolActivity[];
  pendingApprovalSummary?: string;
  startedAt?: number;
  lastEventAt?: number;
}

const GENERIC_TOOL_LABEL_RE = /^(?:tool|execute|shell|command|run_command|bash|powershell|terminal|执行工具|工具记录)$/i;

function extractCommandString(input: Record<string, unknown>, payload?: Record<string, unknown>): string {
  for (const key of ['CommandLine', 'commandLine', 'command_line', 'command', 'cmd', 'script', 'shellCommand']) {
    const val = input[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
    if (Array.isArray(val) && val.every((v) => typeof v === 'string')) {
      const joined = val.join(' ').trim();
      if (joined) return joined;
    }
  }
  if (payload) {
    const direct = str(payload.command);
    if (direct.trim()) return direct.trim();
  }
  return '';
}

function liveToolMeta(kind: string, name: string, command: string): { icon: Step['icon']; kindLabel: string } {
  if (command || kind === 'shell' || kind === 'command' || kind === 'execute') {
    return { icon: 'terminal', kindLabel: '执行命令' };
  }
  if (kind === 'file_edit' || name === 'FileChange') {
    return { icon: 'git', kindLabel: '修改文件' };
  }
  if (kind === 'file_read' || name === 'Read') {
    return { icon: 'paper', kindLabel: '读取文件' };
  }
  if (kind === 'search' || kind === 'web') {
    return { icon: 'search', kindLabel: '搜索检索' };
  }
  const icon = info(kind || name.toLowerCase());
  const kindLabel =
    icon === 'terminal' ? '执行命令'
      : icon === 'git' ? '修改文件'
        : icon === 'paper' ? '读取文件'
          : icon === 'search' ? '搜索检索'
            : '执行工具';
  return { icon, kindLabel };
}

export function extractLiveActivity(
  events: readonly CanonicalEvent[],
  source: string,
): LiveTurnActivity {
  const ordered = [...events].filter((e) => e.sessionId === source).sort((a, b) => a.seq - b.seq);
  let lastUserIdx = -1;
  for (let i = ordered.length - 1; i >= 0; i--) {
    if (ordered[i]!.type === 'message.user' && !ordered[i]!.payload.steered) {
      lastUserIdx = i;
      break;
    }
  }
  const slice = lastUserIdx >= 0 ? ordered.slice(lastUserIdx) : ordered;
  let turnId: string | undefined;
  let startedAt: number | undefined;
  let lastEventAt: number | undefined;
  let phase: LiveTurnActivity['phase'] = 'starting';
  let thinkingText = '';
  const openTools = new Map<string, LiveToolActivity>();
  const pendingApprovals = new Map<string, { summary: string; command?: string; toolKind: string }>();

  const clearSyntheticTools = () => {
    for (const [k, v] of openTools) {
      if (v.synthetic) openTools.delete(k);
    }
  };

  for (const ev of slice) {
    if (ev.turnId) turnId = ev.turnId;
    if (startedAt === undefined) startedAt = ev.createdAt;
    if (lastEventAt === undefined || ev.createdAt > lastEventAt) lastEventAt = ev.createdAt;
    const p = ev.payload;
    switch (ev.type as string) {
      case 'turn.started': {
        if (ev.turnId && ev.turnId !== turnId) {
          turnId = ev.turnId;
          startedAt = ev.createdAt;
          thinkingText = '';
          openTools.clear();
          pendingApprovals.clear();
          phase = 'starting';
        }
        break;
      }
      case 'turn.completed':
      case 'turn.failed':
      case 'turn.cancelled': {
        thinkingText = '';
        openTools.clear();
        pendingApprovals.clear();
        startedAt = undefined;
        phase = 'starting';
        break;
      }
      case 'message.user': {
        if (!p.steered) {
          startedAt = ev.createdAt;
          thinkingText = '';
          openTools.clear();
          pendingApprovals.clear();
          phase = 'starting';
        }
        break;
      }
      case 'thinking.delta': {
        clearSyntheticTools();
        const chunk = str(p.text);
        if (chunk) {
          thinkingText = (thinkingText + chunk).slice(-12_000);
          if (openTools.size === 0 && pendingApprovals.size === 0) phase = 'thinking';
        }
        break;
      }
      case 'thinking.completed': {
        clearSyntheticTools();
        const full = str(p.text);
        if (full) thinkingText = full.slice(-12_000);
        if (openTools.size === 0 && pendingApprovals.size === 0 && phase === 'starting') phase = 'thinking';
        break;
      }
      case 'tool.call.started': {
        clearSyntheticTools();
        const key = str(p.toolCallId) || String(ev.seq);
        const input = record(p.input);
        const kind = str(p.toolKind);
        const name = str(p.toolName);
        const rawSummary = str(p.summary);
        const command = extractCommandString(input, p) || (kind === 'shell' && rawSummary && !GENERIC_TOOL_LABEL_RE.test(rawSummary.trim()) ? rawSummary : '');
        const targetPath = str(input.path) || str(input.file_path) || str(input.filePath) || str(input.relativePath) || str(input.Path) || str(input.TargetFile) || str(input.AbsolutePath) || str(input.FilePath) || undefined;
        const meta = liveToolMeta(kind, name, command);
        const title = rawSummary || name || meta.kindLabel;
        openTools.set(key, {
          startSeq: ev.seq,
          toolCallId: key,
          stepId: `${ev.turnId ?? ''}:${key}`,
          title,
          toolKind: kind || (command ? 'shell' : 'other'),
          kindLabel: meta.kindLabel,
          icon: meta.icon,
          command: command || undefined,
          path: targetPath,
          startedAt: ev.createdAt,
          lastUpdatedAt: ev.createdAt,
        });
        if (pendingApprovals.size === 0) phase = 'tool';
        break;
      }
      case 'tool.call.delta': {
        clearSyntheticTools();
        const key = str(p.toolCallId);
        if (!key) break;
        const deltaOutput = str(p.outputDelta) || str(p.delta) || str(p.text);
        const deltaCommand = str(p.command);
        const deltaSummary = str(p.summary);
        const deltaStatus = str(p.status);
        let cur = openTools.get(key);
        if (!cur) {
          const meta = liveToolMeta(deltaCommand ? 'shell' : 'other', deltaSummary || 'tool', deltaCommand);
          cur = {
            toolCallId: key,
            stepId: `${ev.turnId ?? ''}:${key}`,
            title: deltaSummary || deltaCommand || meta.kindLabel,
            toolKind: deltaCommand ? 'shell' : 'other',
            kindLabel: meta.kindLabel,
            icon: meta.icon,
            command: deltaCommand || undefined,
            startedAt: ev.createdAt,
            lastUpdatedAt: ev.createdAt,
          };
          openTools.set(key, cur);
        }
        cur.lastUpdatedAt = ev.createdAt;
        if (deltaCommand && (!cur.command || GENERIC_TOOL_LABEL_RE.test(cur.command.trim()))) {
          cur.command = deltaCommand;
          cur.icon = 'terminal';
          cur.kindLabel = '执行命令';
        }
        if (deltaSummary && (!cur.title || GENERIC_TOOL_LABEL_RE.test(cur.title.trim()))) {
          cur.title = deltaSummary;
        }
        if (deltaStatus) cur.statusLabel = deltaStatus;
        if (deltaOutput) {
          cur.outputPreview = `${cur.outputPreview ?? ''}${deltaOutput}`.slice(-2_000);
        }
        if (pendingApprovals.size === 0) phase = 'tool';
        break;
      }
      case 'tool.call.completed': {
        clearSyntheticTools();
        const key = str(p.toolCallId) || String(ev.seq);
        openTools.delete(key);
        if (pendingApprovals.size === 0) {
          phase = openTools.size > 0 ? 'tool' : thinkingText ? 'thinking' : 'starting';
        }
        break;
      }
      case 'approval.requested': {
        const ap = record(p.approval);
        const aid = str(ap.id);
        const apInput = record(ap.input);
        const apCommand = extractCommandString(apInput) || (str(ap.kind) === 'command_approval' || str(ap.toolKind) === 'shell' ? str(ap.summary) : '');
        const apSummary = str(ap.summary) || str(ap.toolName) || '待审批操作';
        if (aid && ap.status === 'pending') {
          pendingApprovals.set(aid, {
            summary: apSummary,
            command: apCommand || undefined,
            toolKind: str(ap.toolKind) || (apCommand ? 'shell' : 'other'),
          });
          phase = 'waiting';
        }
        break;
      }
      case 'approval.resolved': {
        const aid = str(p.approvalId);
        const resolvedApproval = aid ? pendingApprovals.get(aid) : undefined;
        if (aid) pendingApprovals.delete(aid);
        const resolvedStatus = str(p.status);
        const wasRejected = p.decision === 'deny' || ['denied', 'expired', 'cancelled'].includes(resolvedStatus);
        if (pendingApprovals.size === 0) {
          if (openTools.size > 0) {
            phase = 'tool';
          } else if (resolvedApproval && !wasRejected) {
            const meta = liveToolMeta(resolvedApproval.toolKind, resolvedApproval.summary, resolvedApproval.command ?? '');
            openTools.set(`approved:${aid}`, {
              toolCallId: `approved:${aid}`,
              stepId: `approval:${aid}`,
              title: resolvedApproval.summary,
              toolKind: resolvedApproval.toolKind,
              kindLabel: meta.kindLabel,
              icon: meta.icon,
              command: resolvedApproval.command,
              startedAt: ev.createdAt,
              lastUpdatedAt: ev.createdAt,
              statusLabel: '已批准，执行中',
              synthetic: true,
            });
            phase = 'tool';
          } else {
            phase = 'thinking';
          }
        }
        break;
      }
      case 'turn_block.ext': {
        const itemId = str(p.itemId) || `ext:${ev.seq}`;
        const key = `ext:${itemId}`;
        const title = str(p.title) || str(p.blockType) || '后台任务';
        const summary = str(p.fallbackSummary);
        const rawStatus = str(p.status);
        if (['completed', 'failed', 'error', 'cancelled', 'done'].includes(rawStatus)) {
          openTools.delete(key);
        } else {
          const prev = openTools.get(key);
          openTools.set(key, {
            toolCallId: key,
            stepId: `${ev.turnId ?? ''}:${key}`,
            title,
            toolKind: 'task',
            kindLabel: '运行任务',
            icon: 'nodes',
            command: prev?.command,
            startedAt: prev?.startedAt ?? ev.createdAt,
            lastUpdatedAt: ev.createdAt,
            outputPreview: summary ? summary.slice(-4_000) : prev?.outputPreview,
            statusLabel: rawStatus === 'waiting' ? '等待中' : '运行中',
          });
          if (pendingApprovals.size === 0) phase = 'tool';
        }
        break;
      }
      case 'message.assistant.delta': {
        clearSyntheticTools();
        if (str(p.text) && pendingApprovals.size === 0) phase = 'responding';
        break;
      }
      case 'message.assistant.completed': {
        clearSyntheticTools();
        if (pendingApprovals.size === 0 && openTools.size > 0) phase = 'tool';
        break;
      }
      default:
        break;
    }
  }

  const activeTools = [...openTools.values()];
  const activeToolTitle = activeTools.at(-1)?.title;
  const pendingApprovalSummary = [...pendingApprovals.values()].at(-1)?.summary;
  return { turnId, phase, thinkingText, activeToolTitle, activeTools, pendingApprovalSummary, startedAt, lastEventAt };
}

export function buildTimeline(events: readonly CanonicalEvent[], source: string,cwd?:string): TimelineRecord[] {
  const out: TimelineRecord[] = [];
  const runs = new Map<string,Run>(), steps = new Map<string,Step>(), requests = new Map<string,{run:Run;item:Step}>();
  const streamedDiff = new Set<string>();
  const assistant = new Map<string,Message>();
  const lastMessage = new Map<string,Message>();
  const groups = new Map<string,Run[]>();
  const boundary=(turn:string)=>{
    const prev=lastMessage.get(turn);
    if(prev){prev.interim=true;prev.streaming=false;}
  };
  const seqs = new Set<number>();
  for (const ev of [...events].sort((a,b)=>a.seq-b.seq)) {
    if (ev.sessionId !== source || seqs.has(ev.seq)) continue;
    seqs.add(ev.seq);
    const p = ev.payload, turn=ev.turnId ?? '', engine = str(p.harnessId)||str(p.driverId)||undefined;
    const getRun = () => {
      let run=runs.get(turn);
      const previous=out[out.length-1];
      if(!run||previous!==run){
        boundary(turn);
        const list=groups.get(turn)??[];
        const id=list.length?turn+':'+ev.seq:turn||String(ev.seq);
        const next:Run&{kind:'run'}={kind:'run',id,turnId:turn,at:ev.createdAt,seq:ev.seq,engine,steps:[],state:'running'};
        list.push(next);groups.set(turn,list);runs.set(turn,next);out.push(next);run=next;
      }
      return run;
    };
    switch (ev.type as string) {
      case 'message.user': {
        const files=Array.isArray(p.attachments) ? p.attachments.map(a=>str(record(a).name)).filter(Boolean) : [];
        out.push({kind:'user',id:p.steered?turn+':steer:'+ev.seq:turn||String(ev.seq),engine,at:ev.createdAt,seq:ev.seq,text:str(p.text),files});
        break;
      }
      case 'message.assistant.delta': case 'message.assistant.completed': {
        const text=str(p.text);
        const messageId=str(p.messageId)||str(p.itemId);
        const key=JSON.stringify([turn,messageId]);
        const done=ev.type==='message.assistant.completed';
        let msg=assistant.get(key);
        const last=lastMessage.get(turn);
        const anonymous=JSON.stringify([turn,'']);
        // Some adapters only assign the final message id at commit time.
        if(!msg&&done&&last&&assistant.get(anonymous)===last&&
            (last.streaming||text.startsWith(last.text))){
          msg=last;assistant.delete(anonymous);assistant.set(key,msg);
        }
        if(!messageId&&msg?.interim&&(!done||!text.startsWith(msg.text)))msg=undefined;
        if(!msg&&done&&last?.streaming&&!messageId)msg=last;
        if(!msg&&!text)break;
        if(!msg){
          boundary(turn);
          msg={kind:'assistant',key:'reply:'+ev.seq,id:turn||String(ev.seq),engine,at:ev.createdAt,seq:ev.seq,text:''};
          out.push(msg);assistant.set(key,msg);lastMessage.set(turn,msg);
        }
        if(done){
          if(text)msg.text=text;
          msg.streaming=false;
          if(!messageId)assistant.delete(key);
        }else{msg.text+=text;msg.streaming=true;}
        if(p.phase==='commentary')msg.interim=true;
        break;
      }
      case 'tool.call.started': case 'tool.call.delta': case 'tool.call.completed': {
        const key=str(p.toolCallId)||String(ev.seq), scoped=turn+':'+key;
        let tool=steps.get(scoped);
        if (!tool) {
          const input=record(p.input);
          const kind=str(p.toolKind),name=str(p.toolName);
          const command=extractCommandString(input,p);
          const changes=Array.isArray(input.changes)?input.changes:[];
          const patch=changes.map(c=>str(record(c).diff)||str(record(c).patch)).filter(Boolean).join('\n');
          const icon=kind==='file_edit'||name==='FileChange'||input.type==='fileChange'?'git':command?'terminal':info(kind||name.toLowerCase());
          const args=preview(p.input);
          tool={id:scoped,title:str(p.summary)||name||'工具记录',icon,state:'running',detail:args,
            started:ev.type==='tool.call.started'?ev.createdAt:undefined,command:command||undefined,
            input:args,diff:patch.slice(0,16000),clipped:patch.length>16000||args.length===16000,
            ...toolFile(kind,name,input,cwd)};
          const run=getRun();run.steps.push(tool);steps.set(scoped,tool);
        } else if (ev.type === 'tool.call.started') {
          const input=record(p.input);
          const kind=str(p.toolKind),name=str(p.toolName);
          const command=extractCommandString(input,p);
          const changes=Array.isArray(input.changes)?input.changes:[];
          const patch=changes.map(c=>str(record(c).diff)||str(record(c).patch)).filter(Boolean).join('\n');
          const args=preview(p.input);
          if(tool.started===undefined)tool.started=ev.createdAt;
          if(command&&(!tool.command||GENERIC_TOOL_LABEL_RE.test(tool.command.trim()))){tool.command=command;tool.icon='terminal';}
          const summary=str(p.summary)||name;
          if(summary&&(!tool.title||GENERIC_TOOL_LABEL_RE.test(tool.title.trim())))tool.title=summary;
          if(args&&!tool.input)tool.input=args;
          if(patch&&!tool.diff)tool.diff=patch.slice(0,16000);
          if(!tool.path){const tf=toolFile(kind,name,input,cwd);if(tf.path)tool.path=tf.path;if(tf.gitReview)tool.gitReview=true;}
        }
        if (ev.type==='tool.call.completed') {
          tool.outcome=str(p.status);
          tool.state=['error','failed','cancelled','declined','denied'].includes(tool.outcome)?'blocking':'ok';
          if(tool.started!==undefined)tool.duration=Math.max(0,ev.createdAt-tool.started);
          if(p.output!==undefined&&p.output!==null&&p.output!==''){
            const formatted=preview(p.output);
            tool.output=formatted;
            if(formatted.length>=16000)tool.clipped=true;
          }
          if(str(p.diff))tool.diff=str(p.diff).slice(0,16000);
          tool.clipped ||= p.outputOmitted===true||p.diffOmitted===true||str(p.output).length>16000||str(p.diff).length>16000;
        }else if(ev.type==='tool.call.delta'){
          const output=(tool.output??'')+str(p.outputDelta||p.delta||p.text);
          const delta=str(p.diffDelta);
          const deltaCmd=str(p.command);
          const deltaSummary=str(p.summary);
          if(deltaCmd&&(!tool.command||GENERIC_TOOL_LABEL_RE.test(tool.command.trim()))){tool.command=deltaCmd;tool.icon='terminal';}
          if(deltaSummary&&(!tool.title||GENERIC_TOOL_LABEL_RE.test(tool.title.trim()))){tool.title=deltaSummary;}
          // Some engines send a proposed change with the input, then stream
          // the actual patch. The first chunk replaces the proposal.
          const diff=(delta&&!streamedDiff.has(scoped)?'':tool.diff??'')+delta;
          if(delta)streamedDiff.add(scoped);
          tool.clipped ||= output.length>16000||diff.length>16000;
          tool.output=output.slice(0,16000);tool.diff=diff.slice(0,16000);
        }
        tool.detail=tool.output||tool.diff||tool.input||'';
        break;
      }
      case 'approval.requested': {
        const ap=record(p.approval), id=str(ap.id);if (!id) break;
        const apInput=record(ap.input);
        const apCommand=str(apInput.command)||str(apInput.CommandLine)||str(apInput.commandLine)||str(apInput.cmd);
        const apSummary=str(ap.summary);
        const apDiff=str(ap.diffPreview);
        const rawTool=str(ap.toolName);
        const isCmdApproval=str(ap.kind)==='command_approval'||str(ap.toolKind)==='command'||str(ap.toolKind)==='shell';
        const command=apCommand||(isCmdApproval&&apSummary?apSummary:undefined);
        const detail=apSummary||apCommand||rawTool;
        const apStatus=str(ap.status);
        const item: Step={
          id:'approval:'+id,
          title:rawTool||apSummary||'请求审批',
          icon:'shield',
          state:apStatus==='pending'?'wait':['denied','expired','cancelled'].includes(apStatus)?'blocking':'ok',
          outcome:apStatus&&apStatus!=='pending'?apStatus:undefined,
          detail,
          command,
          diff:apDiff?apDiff.slice(0,16000):undefined,
          requestId:id,
        };
        const run=getRun();if(item.state==='wait')run.state='waiting';run.steps.push(item);requests.set(id,{run,item});break;
      }
      case 'approval.resolved': {
        const req=requests.get(str(p.approvalId));if (!req) break;
        const resolvedStatus=str(p.status);
        const rejected=p.decision==='deny'||['denied','expired','cancelled'].includes(resolvedStatus);
        req.item.state=rejected?'blocking':'ok';
        req.item.outcome=resolvedStatus||(p.decision==='deny'?'denied':'approved');
        if(req.run.state==='waiting'&&!req.run.steps.some(x=>x.state==='wait'))req.run.state='running'; break;
      }
      case 'turn_block.ext': {
        const itemId = str(p.itemId) || `ext:${ev.seq}`;
        const scoped = turn + ':ext:' + itemId;
        const title = str(p.title) || str(p.blockType) || '扩展进度';
        const summary = str(p.fallbackSummary);
        const rawStatus = str(p.status);
        const state: Step['state'] =
          rawStatus === 'failed' || rawStatus === 'error' || rawStatus === 'cancelled'
            ? 'blocking'
            : rawStatus === 'completed'
              ? 'ok'
              : 'running';
        let step = steps.get(scoped);
        if (!step) {
          step = {
            id: scoped,
            title,
            icon: 'nodes',
            state,
            detail: summary,
            output: summary || undefined,
            started: ev.createdAt,
          };
          const run = getRun();
          run.steps.push(step);
          steps.set(scoped, step);
        } else {
          step.title = title;
          step.state = state;
          if (summary) {
            step.output = summary;
            step.detail = summary;
          }
        }
        break;
      }
      case 'turn.completed': case 'turn.failed': case 'turn.cancelled': {
        const last=lastMessage.get(turn);
        if(last)last.streaming=false;
        for(const run of groups.get(turn)??[]){
          run.state=ev.type==='turn.failed'?'failed':ev.type==='turn.cancelled'?'cancelled':'ready';
          for(const step of run.steps)if(step.state==='running'){step.state='blocking';step.outcome='unfinished';}
        }
        if(ev.type==='turn.failed'){
          const baseMsg=str(p.message)||str(p.errorMessage)||'本轮执行失败';
          const code=str(p.code)||str(p.failureClass);
          const text=code&&!baseMsg.includes(code)?`${baseMsg} (${code})`:baseMsg;
          out.push({kind:'event',id:'error:'+ev.seq,at:ev.createdAt,seq:ev.seq,text});
        }else if(ev.type==='turn.cancelled'&&!(groups.get(turn)?.length)){
          out.push({kind:'event',id:'cancelled:'+ev.seq,at:ev.createdAt,seq:ev.seq,text:'本轮已手动停止'});
        }
        break;
      }
      case 'session.harness_switched': {
        const from = str(p.fromHarnessId), to=str(p.toHarnessId);
        if (from&&to)out.push({kind:'event',id:'handoff:'+ev.seq,at:ev.createdAt,seq:ev.seq,text:`接力 · ${from} → ${to}`});
        break;
      }
    }
  }
  return out;
}
