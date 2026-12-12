import type { AddMcpServerRequest, HarnessInfo, McpServerEntry } from '@harnessmate/protocol';

/** Reflects the existing daemon MCP CLI matrix. Daemon validation remains authoritative. */
export function isMcpConfigurableEngine(engine: Pick<HarnessInfo,'kind'> | undefined): boolean {
  return !!engine&&['codex','claude','agy'].includes(engine.kind);
}

export function supportsMcpTransport(engine: Pick<HarnessInfo,'kind'> | undefined, transport: AddMcpServerRequest['transport']): boolean {
  return isMcpConfigurableEngine(engine)&&(transport!=='sse'||engine?.kind==='claude');
}

export function mcpEntryCanModify(entry: Pick<McpServerEntry,'harnessKind'|'transport'>):boolean {
  // 'unknown' includes Codex's runtime-only discoveries. These need not exist
  // in the editable CLI registry; never offer a destructive operation for one.
  return ['codex','claude','agy'].includes(entry.harnessKind)&&entry.transport!=='unknown';
}

export function mcpEntryCanToggle(entry: Pick<McpServerEntry,'harnessKind'|'transport'|'status'>):boolean {
  return mcpEntryCanModify(entry)&&entry.harnessKind==='agy'&&
    (entry.status==='enabled'||entry.status==='disabled'||entry.status==='connected');
}
