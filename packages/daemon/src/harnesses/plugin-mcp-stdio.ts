import { pluginMcpServerName, pluginMcpTokenEnv, type PluginMcpConnection } from './types.js';

const urlEnv = 'HARNESSMATE_SESSION_MCP_URL';
const bridge = `
const { createInterface } = require('node:readline');
const url = process.env.${urlEnv};
const authorization = 'Bearer ' + process.env.${pluginMcpTokenEnv};
const input = createInterface({ input: process.stdin });
const headers = { authorization, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
let checkingLease = false;
const checkLease = setInterval(async () => {
  if (checkingLease) return;
  checkingLease = true;
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', method: 'ping' }),
      signal: AbortSignal.timeout(2000),
    });
    if (response.status === 403) input.close();
  } catch {
    // The CLI transport can recover from a temporary daemon connection failure.
  } finally {
    checkingLease = false;
  }
}, 2000);
checkLease.unref();
const pending = new Map();
// Tool calls can await a human approval (120s), then an isolated invocation
// (30s), or a desktop target picker and a bounded action. Discovery stays fast.
// A lost answer is not proof that a mutating action did not land. Never replay.
input.once('close', () => {
  clearInterval(checkLease);
  for (const controller of pending.values()) controller.abort();
  pending.clear();
});
input.on('line', async (line) => {
  let request, controller, key;
  try {
    request = JSON.parse(line);
    if (request.method === 'notifications/cancelled') {
      // Cancel the local wait, not an assertion of device-level cancellation.
      // Host authorization and device lease lifecycle govern actual execution.
      pending.get(request.params?.requestId)?.abort();
    }
    if (request.id !== undefined) {
      key = request.id;
      if (pending.has(key)) throw new Error('duplicate in-flight request');
      controller = new AbortController();
      pending.set(key, controller);
    }
    const deadline = AbortSignal.timeout(request.method === 'tools/call' ? 250000 : 8000);
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: line,
      signal: controller ? AbortSignal.any([deadline, controller.signal]) : deadline,
    });
    if (!response.ok) throw new Error('tool bridge unavailable');
    if (response.status === 202 || response.status === 204) return;
    process.stdout.write(JSON.stringify(await response.json()) + '\\n');
  } catch {
    if (request?.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id,
      error: { code: -32000, message: request.method === 'tools/call'
        ? 'HarnessMate plugin tool response unavailable; execution may have occurred. Observe state before retrying.'
        : 'HarnessMate plugin tool connection unavailable' } }) + '\\n');
  } finally {
    if (controller && pending.get(key) === controller) pending.delete(key);
  }
});
`;

export function pluginMcpStdioConfig(connection: PluginMcpConnection) {
  return {
    name: pluginMcpServerName,
    command: process.execPath,
    args: ['--no-warnings', '-e', bridge],
    env: [{ name: 'ELECTRON_RUN_AS_NODE', value: '1' }, { name: urlEnv, value: connection.url },
      { name: pluginMcpTokenEnv, value: connection.token }],
  };
}
