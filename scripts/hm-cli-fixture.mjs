import { createServer } from 'node:http';
import { once } from 'node:events';

// Loopback only. Keep the trace free of headers and model credentials.
export async function createModelFixture(steps) {
  const requests = [];
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404).end();
      return;
    }
    try {
      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 1_000_000) throw new Error('fixture request too large');
      }
      const request = JSON.parse(body);
      const index = requests.length;
      requests.push(request);
      const step = steps[index];
      if (!step) {
        res.writeHead(409).end('Unexpected extra model request');
        return;
      }
      const { chunks, finish = 'stop', truncate, status = 200, usage } =
        typeof step === 'function' ? await step(request) : step;
      if (status !== 200) {
        res.writeHead(status).end('Synthetic model error');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      const frame = (choices, stats) => 'data: ' + JSON.stringify({
        id: 'completion-' + index, object: 'chat.completion.chunk', model: request.model,
        choices, usage: stats,
      }) + '\r\n\r\n';
      for (const delta of chunks) {
        const bytes = Buffer.from(frame([{ index: 0, delta, finish_reason: null }]));
        const firstMultibyte = bytes.findIndex(b => b >= 128);
        const split = firstMultibyte < 0 ? 7 : firstMultibyte + 1;
        res.write(bytes.subarray(0, split));
        await new Promise(resolve => setImmediate(resolve));
        res.write(bytes.subarray(split));
      }
      if (!truncate) {
        res.write(frame([{ index: 0, delta: {}, finish_reason: finish }]));
        if (usage) res.write(frame([], usage));
        res.write('data: [DONE]\r\n\r\n');
      }
      res.end();
    } catch {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
    requests,
    async close() {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

export function toolStep(id, name, args) {
  const value = JSON.stringify(args);
  const split = Math.floor(value.length / 2);
  return {
    chunks: [
      { role: 'assistant', tool_calls: [{
        index: 0, id, type: 'function', function: { name, arguments: value.slice(0, split) },
      }] },
      { tool_calls: [{ index: 0, function: { arguments: value.slice(split) } }] },
    ],
    finish: 'tool_calls',
  };
}
