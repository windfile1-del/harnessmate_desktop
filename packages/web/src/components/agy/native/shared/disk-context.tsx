import { createContext, useContext } from 'react';

export interface AgyDiskSubagentMessage {
  readonly stepIndex: number;
  readonly role: 'user' | 'assistant' | 'system' | 'tool';
  readonly text: string;
  readonly thinking?: string;
  readonly model?: string;
  readonly toolCalls?: ReadonlyArray<{ readonly name: string; readonly summary?: string }>;
  readonly createdAt?: string;
  readonly status?: string;
}

export interface AgyDiskSubagentSummary {
  readonly id: string;
  readonly conversationId?: string;
  readonly role?: string;
  readonly typeName?: string;
  readonly status: string;
  readonly summary?: string;
  readonly updatedAt?: number;
  readonly model?: string;
  readonly swarmRosterName?: string;
  readonly isSwarmMember?: boolean;
  readonly taskDescription?: string;
}

export interface AgyDiskSubagentDetail extends AgyDiskSubagentSummary {
  readonly transcriptLines: readonly string[];
  readonly messages?: readonly AgyDiskSubagentMessage[];
  readonly rawText?: string;
  readonly truncated: boolean;
  readonly transcriptSource?: 'child_jsonl' | 'child_brain_transcript' | 'unavailable';
  readonly sourceUnavailableReason?: string;
}

export interface AgyDiskSwarmMember {
  readonly name: string;
  readonly conversationId: string;
  readonly role: 'coordinator' | 'worker';
  readonly phase: string;
  readonly desiredState?: string;
  readonly model?: string;
  readonly workspaceMode?: string;
  readonly killed?: boolean;
  readonly lastReadSeq?: number;
  readonly taskDescription?: string;
}

export interface AgyDiskSwarmBoardMessage {
  readonly seq: number;
  readonly agent: string;
  readonly text: string;
  readonly time?: string;
  readonly kind?: string;
}

export interface AgyDiskSwarmSnapshot {
  readonly swarmId: string;
  readonly title: string;
  readonly backend?: string;
  readonly createdAt?: string;
  readonly goal?: { readonly title?: string; readonly line?: string };
  readonly threads: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly goal?: string;
    readonly tasks: readonly string[];
  }>;
  readonly members: readonly AgyDiskSwarmMember[];
  readonly board: readonly AgyDiskSwarmBoardMessage[];
  readonly totalBoardMessages: number;
}

export interface AgyDiskContextValue {
  readonly subagents: readonly AgyDiskSubagentSummary[];
  readonly swarm: AgyDiskSwarmSnapshot | null;
  readonly loading: boolean;
  readonly refresh: () => void;
  readonly loadSubagentDetail?: (subagentId: string) => Promise<AgyDiskSubagentDetail | null>;
  readonly launchModeCommand?: (command: string, prompt?: string) => Promise<void>;
}

const AgyDiskContext = createContext<AgyDiskContextValue | null>(null);

export const AgyDiskContextProvider = AgyDiskContext.Provider;

export function useAgyDiskContext(): AgyDiskContextValue | null {
  return useContext(AgyDiskContext);
}
