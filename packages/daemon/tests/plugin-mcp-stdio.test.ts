import http from 'node:http';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { describe, it, expect } from 'vitest';
import { pluginMcpStdioConfig } from '../src/harnesses/plugin-mcp-stdio.js';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP4z8DAAMIM/4EAAB/uBfsL2WiLAAAAAElFTkSuQmCC';

describe('ACP stdio bridge', () => {
  it('waits past the previous 8s deadline for an approved tool and preserves native image blocks', async () => {
    const calls: number[] = [];
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const msg = JSON.parse(Buffer.concat(chunks).toString());
      if (msg.method === 'ping' || msg.id === undefined) { res.writeHead(202).end(); return; }
      expect(req.headers.authorization).toBe('Bearer synthetic');
      if (msg.method === 'tools/call') {
        calls.push(msg.id);
        await new Promise(resolve => setTimeout(resolve, 8250));
      }
      res.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{content:[{type:'text',text:'Synthetic'},{type:'image',mimeType:'image/png',data:png}]}}));
    });
    server.listen(0,'127.0.0.1'); await once(server,'listening');
    const address = server.address() as {port:number};
    const config = pluginMcpStdioConfig({url:`http://127.0.0.1:${address.port}/mcp`,token:'synthetic'});
    const child = spawn(config.command,config.args,{stdio:['pipe','pipe','pipe'],env:Object.fromEntries(config.env.map(e=>[e.name,e.value]))});
    const lines = createInterface({input:child.stdout});
    try {
      const next = once(lines,'line');
      child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'test',arguments:{}}})+'\n');
      const [line] = await next;
      const result = JSON.parse(line).result;
      expect(calls).toEqual([1]);
      expect(result.content[0].text).toBe('Synthetic');
      expect(result.content[1]).toEqual({type:'image',mimeType:'image/png',data:png});
    } finally {
      child.stdin.end(); child.kill(); lines.close();
      server.closeAllConnections(); await new Promise<void>(resolve => server.close(()=>resolve()));
    }
  }, 18_000);

  it('cancels a local wait without replaying a mutating tool request or claiming it did not execute', async () => {
    let handled = false, calls = 0;
    const server = http.createServer(async (req, res) => {
      const chunks:Buffer[]=[];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const msg=JSON.parse(Buffer.concat(chunks).toString());
      if (msg.method==='tools/call') { calls++; handled=true; return; }
      res.writeHead(202).end();
    });
    server.listen(0,'127.0.0.1'); await once(server,'listening');
    const config=pluginMcpStdioConfig({url:`http://127.0.0.1:${(server.address() as {port:number}).port}/mcp`,token:'synthetic'});
    const child=spawn(config.command,config.args,{stdio:['pipe','pipe','pipe'],env:Object.fromEntries(config.env.map(e=>[e.name,e.value]))});
    const lines=createInterface({input:child.stdout});
    try {
      const next=once(lines,'line');
      child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:42,method:'tools/call',params:{name:'mutating_fixture',arguments:{}}})+'\n');
      for(let n=0;n<100&&!handled;n++)await new Promise(r=>setTimeout(r,25));
      expect(handled).toBe(true);
      child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:42}})+'\n');
      const [line]=await next;
      expect(JSON.parse(line).error.message).toContain('execution may have occurred');
      expect(calls).toBe(1);
    } finally {
      child.stdin.end();child.kill();lines.close();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));
    }
  }, 8_000);
});
