import Fastify from 'fastify';
import { describe, it, expect, vi } from 'vitest';
import { normalizeModelToolResult, encodeModelToolMcpResult } from '../src/plugin-host/model-tool-result.js';
import { registerPluginMcp } from '../src/plugins/plugin-mcp.js';
import { extractAcpToolOutput } from '../src/harnesses/acp/strict-acp-adapter.js';
import type { PluginCapabilities } from '../src/plugins/plugin-capabilities.js';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP4z8DAAMIM/4EAAB/uBfsL2WiLAAAAAElFTkSuQmCC';
const visual = { content: [{ type: 'text', text: 'Observed' }, { type: 'image', mimeType: 'image/png', data: png }] } as const;

describe('generic plugin model tool results', () => {
  it('preserves legacy text and accepts native inline images', () => {
    expect(normalizeModelToolResult('hello')).toBe('hello');
    expect(normalizeModelToolResult({ legacy: true })).toBe('{"legacy":true}');
    expect(normalizeModelToolResult(visual)).toEqual(visual);
    expect(encodeModelToolMcpResult('hello')).toEqual({ content: [{ type: 'text', text: 'hello' }] });
    expect(normalizeModelToolResult({ content: [{ type: 'text', text: 'denied' }], isError: true })).toEqual({ content: [{ type: 'text', text: 'denied' }], isError: true });
  });
  it('fails closed without echoing invalid bytes, external references or oversized payloads', () => {
    const invalid: unknown[] = [
      { content: [{ type: 'resource_link', uri: 'file:///private.png' }] },
      { content: [{ type: 'image', mimeType: 'image/png', data: 'data:image/png;base64,' + png }] },
      { content: [{ type: 'image', mimeType: 'image/svg+xml', data: png }] },
      { content: [{ type: 'image', mimeType: 'image/jpeg', data: png }] },
      { content: [{ type: 'image', mimeType: 'image/png', data: png, url: 'https://example.invalid' }] },
      { content: [{ type: 'image', mimeType: 'image/png', data: 'privatebytes?!' }] },
      { content: [{ type: 'text', text: 'x'.repeat(65_537) }] },
      { content: [{ type: 'image', mimeType: 'image/png', data: Buffer.alloc(2*1024*1024+1).toString('base64') }] },
    ];
    for (const x of invalid) expect(() => normalizeModelToolResult(x)).toThrow(/Invalid model tool content result; execution may have occurred/);
  });
  it('uses canonical byte accounting across all images and rejects nonzero unused pad bits', () => {
    // Only transport shape is validated here; this is a synthetic magic/header
    // payload, not a claim to decode its image pixels.
    const signature=Buffer.from([137,80,78,71,13,10,26,10]);
    const half=Buffer.concat([signature,Buffer.alloc(1024*1024-signature.length)]).toString('base64');
    const part={type:'image',mimeType:'image/png',data:half};
    expect(normalizeModelToolResult({content:[part,part]})).toEqual({content:[part,part]});
    expect(()=>normalizeModelToolResult({content:[part,part,{type:'image',mimeType:'image/png',data:png}]})).toThrow(/Invalid model tool content result/);
    const canonical=signature.toString('base64');
    const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const last=canonical.length-2;
    const nonCanonical=canonical.slice(0,last)+alphabet[alphabet.indexOf(canonical[last])+1]+canonical.slice(last+1);
    expect(Buffer.from(nonCanonical,'base64')).toEqual(signature);
    expect(()=>normalizeModelToolResult({content:[{type:'image',mimeType:'image/png',data:nonCanonical}]})).toThrow(/Invalid model tool content result/);
  });
  it('preserves image data through the real MCP HTTP endpoint without embedding it in text', async () => {
    const app = Fastify();
    const lease = { sessionId: 's', harnessId: 'h' };
    const invoke = vi.fn(async (_lease, name) => name === 'test_image' ? visual : 'old text');
    const caps = { getLease: (auth: string) => auth === 'Bearer synthetic' ? lease : undefined, isLeaseActive:()=>true, dispatchLeaseTool: invoke };
    registerPluginMcp(app, caps as unknown as PluginCapabilities);
    try {
      const call = (name: string, token = 'synthetic') => app.inject({ method: 'POST', url: '/api/v1/plugin-tools', headers: { authorization: 'Bearer ' + token }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } } });
      expect((await call('test_image', 'wrong')).statusCode).toBe(403);
      expect(invoke).not.toHaveBeenCalled();
      const imageResponse = (await call('test_image')).json().result;
      expect(imageResponse).toEqual(visual);
      expect(imageResponse.content[0].text).not.toContain(png);
      expect(Buffer.from(imageResponse.content[1].data, 'base64')).toEqual(Buffer.from(png, 'base64'));
      expect((await call('test_text')).json().result).toEqual({ content: [{ type: 'text', text: 'old text' }] });
    } finally { await app.close(); }
  });
  it('withholds in-flight native image content when session authorization changes before response', async () => {
    const app=Fastify(); let active=true;
    let release!:()=>void;
    let started!:()=>void;
    const entered=new Promise<void>(resolve=>{started=resolve;});
    const blocked=new Promise<void>(resolve=>{release=resolve;});
    const lease={sessionId:'s',harnessId:'h',tools:[{name:'test_image'}]};
    const caps={getLease:(auth:string)=>auth==='Bearer synthetic'&&active?lease:undefined,isLeaseActive:()=>active,
      dispatchLeaseTool:async()=>{started();await blocked;return visual;}};
    registerPluginMcp(app,caps as unknown as PluginCapabilities);
    try {
      const response=app.inject({method:'POST',url:'/api/v1/plugin-tools',headers:{authorization:'Bearer synthetic'},payload:{jsonrpc:'2.0',id:7,method:'tools/call',params:{name:'test_image',arguments:{}}}});
      await entered; active=false; release();
      const res=(await response).json().result;
      expect(res.isError).toBe(true);
      expect(res.content.every((part:{type:string})=>part.type==='text')).toBe(true);
      expect(JSON.stringify(res)).not.toContain(png);
      expect(JSON.stringify(res)).toContain('result withheld');
      expect('imageResponseAtByTool' in lease).toBe(false);
    } finally { release();await app.close(); }
  });
  it('keeps ACP timeline text but omits native image content bytes in either rawOutput representation', () => {
    for (const rawOutput of [visual, JSON.stringify(visual)]) {
      const summary = extractAcpToolOutput({ rawOutput })!;
      expect(summary).toContain('Observed');
      expect(summary).toContain('omitted');
      expect(summary).not.toContain(png);
    }
    expect(extractAcpToolOutput({ rawOutput: '{"ordinary": true}' })).toBe('{"ordinary": true}');
  });
});
