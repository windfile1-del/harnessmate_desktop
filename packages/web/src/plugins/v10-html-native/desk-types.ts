import type { TerminalContextChip, Attachment, CanonicalEvent, HarnessInfo, InstalledPluginInfo, Session, Workspace } from '@harnessmate/protocol';

export type PageId = 'plugin-pages' | 'home' | 'work' | 'history' | 'search' | 'archive-detail' | 'import' | 'approval' | 'approval-detail' | 'rule'
  | 'ledger' | 'inbox' | 'parallel' | 'batch-new' | 'batch-view' | 'batch-detail' | 'tools' | 'tool-detail' | 'connect'
  | 'engine-detail' | 'plugin-detail' | 'mcp-detail' | 'device-detail' | 'settings' | 'project-detail' | 'work-fork' | 'work-export';
export interface DeskRoute { page: PageId; id?: string; tab?: string; }
export interface DeskDialog { kind: string; payload?: Record<string, unknown>; }
export interface VerifiedContext {
  contextTokens: number;
  modelContextWindow: number;
  harnessId: string;
  nativeSessionId: string;
  requestedModel: string | null;
  actualModel: string | null;
}
export interface DeskRequest {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  signal?: AbortSignal;
}
export interface DeskScope {
  workspaceId?: string;
  sessionId?: string;
  instanceId?: string;
  signal?: AbortSignal;
}
export interface DeskApi {
  get<T>(path: string, signal?: AbortSignal): Promise<T>;
  request<T>(path: string, options?: DeskRequest): Promise<T>;
  invoke<T>(contract: string, method: string, args?: unknown[], scope?: DeskScope): Promise<T>;
}
export interface PendingSend {
  sessionId: string;
  requestId: string;
  text: string;
  attachments: readonly Attachment[];
  createdAt: number;
  steered?: boolean;
}
export interface DeskApp {
  api: DeskApi;
  route: DeskRoute;
  dialog: DeskDialog | null;
  session: Session | null;
  workspace: Workspace | null;
  workspaces: readonly Workspace[];
  sessions: readonly Session[];
  harnesses: readonly HarnessInfo[];
  plugins: readonly InstalledPluginInfo[];
  slashCommands?: readonly import('./commands').Workflow[];
  finish?:import('./WorkSignal').Finish;
  events: readonly CanonicalEvent[];
  eventsLoading: boolean;
  eventsMore: boolean;
  pendingSend?: PendingSend;
  connected: boolean;
  tone: 'light' | 'dark';
  reducedMotion: boolean;
  pinned: ReadonlySet<string>;
  openManagement?(tab:'plugins'|'instances'|'engines',details?:{pluginTab:'installed'|'catalog'|'install';pluginId?:string}):Promise<void>;
  composerActions?:import('react').ReactNode;
  importContribution?(sessionId:string,delta:{text:string;attachments:Attachment[]}):void;
  draft: string;
  terminalContexts?: readonly TerminalContextChip[];
  attachTerminal?(chip:TerminalContextChip):void;
  detachTerminal?(id:string):void;
  draftAttachments: readonly Attachment[];
  verifiedContext: VerifiedContext | null;
  go(page: PageId, id?: string, tab?: string): void;
  setTone(tone: 'light' | 'dark'): void;
  setReducedMotion(value:boolean): void;
  openDialog(kind: string, payload?: Record<string, unknown>): void;
  closeDialog(): void;
  chooseWorkspace(workspaceId: string): void;
  openSession(id: string, turnId?: string): void;
  refresh(): Promise<void>;
  loadMoreEvents(): Promise<void>;
  notify(message:string, tone?: 'info' | 'ok' | 'error'): void;
  confirm(title: string, description: string): Promise<boolean>;
  setDraft(text: string): void;
  appendDraft(text: string): void;
  attachFiles(list: readonly File[]): Promise<void>;
  attachReference(path:string): Promise<void>;
  attachLocalPaths?(paths: readonly string[]): Promise<number>;
  detachFile(id: string): void;
  sendDraft(): Promise<string|void>;
  sendText?(text: string): Promise<boolean>;
  interrupt(): Promise<void>;
  togglePin(id: string): Promise<void>;
  archiveSession?(id: string, archived: boolean): Promise<boolean>;
  deleteSession?(id: string): Promise<boolean>;
  onTriageChanged?(row:import('@harnessmate/protocol').SessionTriageState):void;
}
