export type ReadOnlyOrchestratorToolName =
  | 'hm_list_harnesses'
  | 'hm_list_subagents'
  | 'hm_get_subagent_result';

export type MutatingOrchestratorToolName =
  | 'hm_plugin_project'
  | 'hm_delegate_task'
  | 'hm_send_to_subagent'
  | 'hm_stop_subagent';

export type OrchestratorToolName =
  | ReadOnlyOrchestratorToolName
  | MutatingOrchestratorToolName;

export declare const READ_ONLY_ORCHESTRATOR_TOOL_NAMES: readonly ReadOnlyOrchestratorToolName[];
export declare const MUTATING_ORCHESTRATOR_TOOL_NAMES: readonly MutatingOrchestratorToolName[];
export declare const ORCHESTRATOR_TOOL_NAMES: readonly OrchestratorToolName[];

export declare const DEFAULT_ORCHESTRATOR_TIMEOUT_MS: number;
export declare const MIN_ORCHESTRATOR_TIMEOUT_MS: number;
export declare const MAX_ORCHESTRATOR_TIMEOUT_MS: number;
export declare const MAX_ORCHESTRATOR_RESULT_CHARS: number;
export declare const MAX_ORCHESTRATOR_ARGS_BYTES: number;
export declare const MAX_DESCRIPTOR_DESC_CHARS: number;
export declare const MAX_EVENT_SUMMARY_CHARS: number;
export declare const MAX_EVENT_OUTPUT_CHARS: number;

export interface NormalizedOrchestratorDescriptor {
  name: OrchestratorToolName;
  description: string;
  parameters: Record<string, unknown>;
  readOnly: boolean;
}

export type OrchestratorArgsValidationResult =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; error: string };

export declare function isKnownOrchestratorTool(name: unknown): name is OrchestratorToolName;
export declare function isReadOnlyOrchestratorTool(name: unknown): name is ReadOnlyOrchestratorToolName;
export declare function isMutatingOrchestratorTool(name: unknown): name is MutatingOrchestratorToolName;
export declare function resolveOrchestratorTimeoutMs(raw: unknown): number;
export declare function sanitizeOrchestratorText(text: unknown, apiKey?: string): string;
export declare function boundOrchestratorResultText(
  rawText: unknown,
  apiKey?: string,
  maxChars?: number,
): { text: string; truncated: boolean; originalLength: number };
export declare function normalizeOrchestratorDescriptors(
  rawTools: unknown,
  apiKey?: string,
): NormalizedOrchestratorDescriptor[];
export declare function validateOrchestratorArgs(
  name: unknown,
  rawArgs: unknown,
): OrchestratorArgsValidationResult;
