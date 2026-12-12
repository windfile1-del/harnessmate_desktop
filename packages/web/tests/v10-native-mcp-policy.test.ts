import { describe, expect, it } from 'vitest';
import { isMcpConfigurableEngine, mcpEntryCanModify, mcpEntryCanToggle, supportsMcpTransport } from '../src/plugins/v10-html-native/tools-mcp-policy';

describe('V10 reflects the real MCP CLI capability matrix',()=>{
  it('offers editable endpoints only for supported engines, with SSE restricted to Claude',()=>{
    for(const kind of ['codex','agy','claude']){
      const engine={kind};
      expect(isMcpConfigurableEngine(engine)).toBe(true);
      expect(supportsMcpTransport(engine,'http')).toBe(true);
      expect(supportsMcpTransport(engine,'stdio')).toBe(true);
      expect(supportsMcpTransport(engine,'sse')).toBe(kind==='claude');
    }
    expect(supportsMcpTransport({kind:'acp'},'http')).toBe(false);
    expect(supportsMcpTransport(undefined,'http')).toBe(false);
  });
  it('never offers mutation for runtime-only metadata or enables unsupported CLI toggles',()=>{
    expect(mcpEntryCanModify({harnessKind:'codex',transport:'unknown'})).toBe(false);
    expect(mcpEntryCanModify({harnessKind:'codex',transport:'http'})).toBe(true);
    expect(mcpEntryCanToggle({harnessKind:'codex',transport:'http',status:'enabled'})).toBe(false);
    expect(mcpEntryCanToggle({harnessKind:'claude',transport:'sse',status:'enabled'})).toBe(false);
    expect(mcpEntryCanToggle({harnessKind:'agy',transport:'http',status:'disabled'})).toBe(true);
    expect(mcpEntryCanToggle({harnessKind:'agy',transport:'http',status:'auth_required'})).toBe(false);
    expect(mcpEntryCanToggle({harnessKind:'agy',transport:'unknown',status:'disabled'})).toBe(false);
  });
});
