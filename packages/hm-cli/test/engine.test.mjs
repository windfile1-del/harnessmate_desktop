import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';

import * as engineModule from '../src/engine.mjs';
import { runAgent } from '../src/engine.mjs';
import { createModelFixture, toolStep } from '../../../scripts/hm-cli-fixture.mjs';

async function withLoopbackServer(handler, fn) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  try {
    return await fn({ baseUrl, port, server });
  } finally {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
}

async function withMockFetch(mockFetch, fn) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = mockFetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function makeChunkedStream(chunks) {
  return new ReadableStream({
    async start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk);
        await new Promise((resolve) => setImmediate(resolve));
      }
      controller.close();
    },
  });
}

test('module exports only runAgent', () => {
  assert.deepEqual(Object.keys(engineModule), ['runAgent']);
  assert.equal(typeof runAgent, 'function');
});

test('SSE streaming multi-step tool loop with UTF-8 split chunks, usage, and paired history', async () => {
  const fixture = await createModelFixture([
    {
      ...toolStep('call_1', 'read_file', { path: '说明.md' }),
      usage: {
        prompt_tokens: 100,
        completion_tokens: 20,
        prompt_tokens_details: { cached_tokens: 40 },
      },
    },
    {
      chunks: [
        { role: 'assistant', content: '你好，' },
        { content: '世界！完成检查。' },
      ],
      finish: 'stop',
      usage: {
        prompt_tokens: 150,
        completion_tokens: 35,
        prompt_tokens_details: { cached_tokens: 100 },
      },
    },
  ]);

  try {
    const inputMessages = [
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: '请读取说明.md' },
    ];
    const tools = [
      {
        type: 'function',
        function: {
          name: 'read_file',
          description: 'Read a file',
          parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
        },
      },
    ];
    const deltas = [];
    const usages = [];
    const executed = [];

    const result = await runAgent({
      baseUrl: fixture.baseUrl,
      apiKey: 'sk-local-test-token-123456',
      model: 'test-model',
      messages: inputMessages,
      tools,
      maxSteps: 5,
      signal: new AbortController().signal,
      onText: (delta) => deltas.push(delta),
      onUsage: (usage) => usages.push(usage),
      execute: async (req) => {
        executed.push(req);
        return JSON.stringify({ ok: true, content: '文档内容' });
      },
    });

    assert.equal(result.text, '你好，世界！完成检查。');
    assert.equal(deltas.join(''), '你好，世界！完成检查。');
    assert.deepEqual(executed, [{ id: 'call_1', name: 'read_file', args: { path: '说明.md' } }]);
    assert.deepEqual(usages, [
      { inputTokens: 100, outputTokens: 20, cachedTokens: 40 },
      { inputTokens: 150, outputTokens: 35, cachedTokens: 100 },
    ]);

    // Input messages array must not be mutated.
    assert.equal(inputMessages.length, 2);

    // Returned messages contain original + assistant(tool_calls) + tool + final assistant.
    assert.equal(result.messages.length, 5);
    assert.equal(result.messages[2].role, 'assistant');
    assert.equal(result.messages[2].content, null);
    assert.equal(result.messages[2].tool_calls.length, 1);
    assert.equal(result.messages[2].tool_calls[0].id, 'call_1');
    assert.equal(result.messages[2].tool_calls[0].function.name, 'read_file');
    assert.deepEqual(result.messages[3], {
      role: 'tool',
      tool_call_id: 'call_1',
      content: JSON.stringify({ ok: true, content: '文档内容' }),
    });
    assert.deepEqual(result.messages[4], {
      role: 'assistant',
      content: '你好，世界！完成检查。',
    });

    // Second request includes paired assistant and tool messages.
    assert.equal(fixture.requests.length, 2);
    assert.equal(fixture.requests[0].model, 'test-model');
    assert.equal(fixture.requests[0].stream, true);
    assert.equal(fixture.requests[0].messages.length, 2);
    assert.equal(fixture.requests[1].messages.length, 4);
    assert.equal(fixture.requests[1].messages[2].role, 'assistant');
    assert.equal(fixture.requests[1].messages[3].role, 'tool');
    assert.equal(fixture.requests[1].messages[3].tool_call_id, 'call_1');
  } finally {
    await fixture.close();
  }
});

test('SSE interleaved multi-tool calls reconstruct by index, execute serially, and report usage once per request', async () => {
  let reqCount = 0;
  const eventsOrder = [];
  const usages = [];

  await withLoopbackServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    reqCount += 1;
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });

    if (reqCount === 1) {
      const frames = [
        ': keepalive comment\r',
        '\n',
        'data: ' + JSON.stringify({
          choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: 'call_b', type: 'function', function: { name: 'second_tool', arguments: '{"n":' } }] }, finish_reason: null }],
          usage: { prompt_tokens: 10, completion_tokens: 1 },
        }) + '\r',
        '\n\r\n',
        'data: ' + JSON.stringify({
          choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'first_tool', arguments: '{"k":"v"}' } }] }, finish_reason: null }],
          usage: null,
        }) + '\n\n',
        'data: ' + JSON.stringify({
          choices: [{ index: 0, delta: { tool_calls: [{ index: 1, function: { arguments: '2}' } }] }, finish_reason: null }],
        }) + '\n\n',
        'data: ' + JSON.stringify({
          choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 55, completion_tokens: 15, prompt_tokens_details: { cached_tokens: 5 } },
        }) + '\n\n',
        'data: [DONE]\n\n',
      ];
      for (const part of frames) {
        res.write(part);
        await new Promise((resolve) => setImmediate(resolve));
      }
      res.end();
      return;
    }

    res.write('data: ' + JSON.stringify({
      choices: [{ index: 0, delta: { content: 'All done.' }, finish_reason: null }],
    }) + '\n\n');
    res.write('data: ' + JSON.stringify({
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 80, completion_tokens: 4 },
    }) + '\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
  }, async ({ baseUrl }) => {
    const result = await runAgent({
      baseUrl,
      model: 'm1',
      messages: [{ role: 'user', content: 'run two tools' }],
      tools: [
        { type: 'function', function: { name: 'first_tool', parameters: { type: 'object' } } },
        { type: 'function', function: { name: 'second_tool', parameters: { type: 'object' } } },
      ],
      maxSteps: 4,
      signal: new AbortController().signal,
      onUsage: (u) => usages.push(u),
      execute: async ({ id, name, args }) => {
        eventsOrder.push(`start:${id}:${name}`);
        await new Promise((resolve) => setTimeout(resolve, id === 'call_a' ? 30 : 5));
        eventsOrder.push(`end:${id}:${JSON.stringify(args)}`);
        return `ok:${id}`;
      },
    });

    assert.equal(result.text, 'All done.');
    assert.deepEqual(eventsOrder, [
      'start:call_a:first_tool',
      'end:call_a:{"k":"v"}',
      'start:call_b:second_tool',
      'end:call_b:{"n":2}',
    ]);
    assert.deepEqual(usages, [
      { inputTokens: 55, outputTokens: 15, cachedTokens: 5 },
      { inputTokens: 80, outputTokens: 4, cachedTokens: 0 },
    ]);
  });
});

test('non-streaming JSON chat completions response with tool call and final reply', async () => {
  let reqCount = 0;
  const textChunks = [];
  const usages = [];
  const executed = [];

  await withLoopbackServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    reqCount += 1;
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    if (reqCount === 1) {
      res.end(JSON.stringify({
        id: 'chatcmpl-1',
        choices: [
          {
            index: 0,
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: 'Checking...',
              tool_calls: [
                {
                  id: 'call_json_1',
                  type: 'function',
                  function: { name: 'stat', arguments: '{"file":"a.js"}' },
                },
              ],
            },
          },
        ],
        usage: {
          prompt_tokens: 42,
          completion_tokens: 11,
          prompt_cache_hit_tokens: 12,
        },
      }));
      return;
    }
    res.end(JSON.stringify({
      id: 'chatcmpl-2',
      choices: [
        {
          index: 0,
          finish_reason: 'stop',
          message: { role: 'assistant', content: 'Verified a.js.' },
        },
      ],
      usage: {
        input_tokens: 60,
        output_tokens: 8,
        input_tokens_details: { cached_tokens: 20 },
      },
    }));
  }, async ({ baseUrl }) => {
    const result = await runAgent({
      baseUrl,
      model: 'json-model',
      messages: [{ role: 'user', content: 'check a.js' }],
      tools: [{ type: 'function', function: { name: 'stat', parameters: { type: 'object' } } }],
      maxSteps: 4,
      signal: new AbortController().signal,
      onText: (d) => textChunks.push(d),
      onUsage: (u) => usages.push(u),
      execute: async (call) => {
        executed.push(call);
        return 'size=128';
      },
    });

    assert.equal(result.text, 'Verified a.js.');
    assert.deepEqual(textChunks, ['Checking...', 'Verified a.js.']);
    assert.deepEqual(executed, [{ id: 'call_json_1', name: 'stat', args: { file: 'a.js' } }]);
    assert.deepEqual(usages, [
      { inputTokens: 42, outputTokens: 11, cachedTokens: 12 },
      { inputTokens: 60, outputTokens: 8, cachedTokens: 20 },
    ]);
    assert.equal(result.messages[1].content, 'Checking...');
    assert.equal(result.messages[2].tool_call_id, 'call_json_1');
    assert.equal(result.messages[3].content, 'Verified a.js.');
  });
});

test('truncated SSE stream never invokes execute (fixture truncate, missing [DONE], finish_reason=length, socket reset)', async () => {
  // 1. Using hm-cli-fixture truncate: true
  const fixture = await createModelFixture([
    {
      chunks: [
        {
          role: 'assistant',
          tool_calls: [{ index: 0, id: 'call_trunc', type: 'function', function: { name: 'edit_file', arguments: '{"path":"a.js"' } }],
        },
      ],
      truncate: true,
    },
  ]);

  try {
    let executedCount = 0;
    await assert.rejects(
      () => runAgent({
        baseUrl: fixture.baseUrl,
        model: 'm1',
        messages: [{ role: 'user', content: 'edit' }],
        tools: [{ type: 'function', function: { name: 'edit_file', parameters: { type: 'object' } } }],
        maxSteps: 3,
        signal: new AbortController().signal,
        execute: async () => {
          executedCount += 1;
          return 'should never run';
        },
      }),
      (err) => err.code === 'stream_truncated',
    );
    assert.equal(executedCount, 0);
  } finally {
    await fixture.close();
  }

  // 2. Complete JSON args + finish_reason, but missing data: [DONE]
  await withLoopbackServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'run', arguments: '{}' } }] }, finish_reason: null }],
    }) + '\n\n');
    res.write('data: ' + JSON.stringify({
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
    }) + '\n\n');
    res.end(); // No [DONE]
  }, async ({ baseUrl }) => {
    let executedCount = 0;
    await assert.rejects(
      () => runAgent({
        baseUrl,
        model: 'm1',
        messages: [{ role: 'user', content: 'go' }],
        tools: [{ type: 'function', function: { name: 'run', parameters: { type: 'object' } } }],
        maxSteps: 3,
        signal: new AbortController().signal,
        execute: async () => {
          executedCount += 1;
          return 'nope';
        },
      }),
      (err) => err.code === 'stream_truncated',
    );
    assert.equal(executedCount, 0);
  });

  // 3. finish_reason: 'length' with tool calls
  await withLoopbackServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'run', arguments: '{}' } }] }, finish_reason: 'length' }],
    }) + '\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
  }, async ({ baseUrl }) => {
    let executedCount = 0;
    await assert.rejects(
      () => runAgent({
        baseUrl,
        model: 'm1',
        messages: [{ role: 'user', content: 'go' }],
        tools: [{ type: 'function', function: { name: 'run', parameters: { type: 'object' } } }],
        maxSteps: 3,
        signal: new AbortController().signal,
        execute: async () => {
          executedCount += 1;
          return 'nope';
        },
      }),
      (err) => err.code === 'stream_truncated',
    );
    assert.equal(executedCount, 0);
  });

  // 4. finish_reason: 'tool_calls' with zero tool calls
  await withLoopbackServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
    }) + '\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
  }, async ({ baseUrl }) => {
    let executedCount = 0;
    await assert.rejects(
      () => runAgent({
        baseUrl,
        model: 'm1',
        messages: [{ role: 'user', content: 'go' }],
        tools: [],
        maxSteps: 3,
        signal: new AbortController().signal,
        execute: async () => {
          executedCount += 1;
          return 'nope';
        },
      }),
      (err) => err.code === 'stream_truncated',
    );
    assert.equal(executedCount, 0);
  });

  // 5. Abrupt socket destroy mid-stream after headers & partial frame flushed
  await withLoopbackServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.flushHeaders();
    res.write(
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"run","arguments":"{\\"a\\":1}"}}]}}]}\n\n',
      () => {
        setTimeout(() => res.socket?.destroy(), 15);
      },
    );
  }, async ({ baseUrl }) => {
    let executedCount = 0;
    await assert.rejects(
      () => runAgent({
        baseUrl,
        model: 'm1',
        messages: [{ role: 'user', content: 'go' }],
        tools: [{ type: 'function', function: { name: 'run', parameters: { type: 'object' } } }],
        maxSteps: 3,
        signal: new AbortController().signal,
        execute: async () => {
          executedCount += 1;
          return 'nope';
        },
      }),
      (err) => err.code === 'stream_truncated',
    );
    assert.equal(executedCount, 0);
  });
});

test('tool call batch validation rejects missing id, duplicate id, invalid JSON, and non-object args before running any tool', async () => {
  const invalidBatches = [
    {
      label: 'missing id on second call',
      toolCalls: [
        { index: 0, id: 'valid_1', type: 'function', function: { name: 'a', arguments: '{"ok":true}' } },
        { index: 1, id: '', type: 'function', function: { name: 'b', arguments: '{"ok":true}' } },
      ],
    },
    {
      label: 'duplicate id in same response',
      toolCalls: [
        { index: 0, id: 'dup_1', type: 'function', function: { name: 'a', arguments: '{"ok":true}' } },
        { index: 1, id: 'dup_1', type: 'function', function: { name: 'b', arguments: '{"ok":true}' } },
      ],
    },
    {
      label: 'array arguments',
      toolCalls: [
        { index: 0, id: 'arr_1', type: 'function', function: { name: 'a', arguments: '[1,2,3]' } },
      ],
    },
    {
      label: 'primitive string arguments',
      toolCalls: [
        { index: 0, id: 'str_1', type: 'function', function: { name: 'a', arguments: '"hello"' } },
      ],
    },
    {
      label: 'null arguments',
      toolCalls: [
        { index: 0, id: 'null_1', type: 'function', function: { name: 'a', arguments: 'null' } },
      ],
    },
    {
      label: 'empty string arguments',
      toolCalls: [
        { index: 0, id: 'empty_1', type: 'function', function: { name: 'a', arguments: '' } },
      ],
    },
    {
      label: 'malformed JSON arguments on second call',
      toolCalls: [
        { index: 0, id: 'ok_1', type: 'function', function: { name: 'a', arguments: '{}' } },
        { index: 1, id: 'bad_2', type: 'function', function: { name: 'b', arguments: '{bad' } },
      ],
    },
  ];

  for (const scenario of invalidBatches) {
    const fixture = await createModelFixture([
      {
        chunks: [{ role: 'assistant', tool_calls: scenario.toolCalls }],
        finish: 'tool_calls',
      },
    ]);
    try {
      let executedCount = 0;
      await assert.rejects(
        () => runAgent({
          baseUrl: fixture.baseUrl,
          model: 'm1',
          messages: [{ role: 'user', content: scenario.label }],
          tools: [{ type: 'function', function: { name: 'a', parameters: { type: 'object' } } }],
          maxSteps: 3,
          signal: new AbortController().signal,
          execute: async () => {
            executedCount += 1;
            return 'must not execute';
          },
        }),
        (err) => err.code === 'invalid_tool_call',
        `expected invalid_tool_call for ${scenario.label}`,
      );
      assert.equal(executedCount, 0, `expected 0 executions for ${scenario.label}`);
    } finally {
      await fixture.close();
    }
  }
});

test('maxSteps validation and step budget enforcement stop issuing new requests', async () => {
  for (const invalidMaxSteps of [0, -1, 41, 2.5, Number.NaN, '5', null]) {
    await assert.rejects(
      () => runAgent({
        baseUrl: 'http://127.0.0.1:9/v1',
        model: 'm1',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        maxSteps: invalidMaxSteps,
        signal: new AbortController().signal,
      }),
      (err) => err.code === 'invalid_config',
    );
  }

  const fixture = await createModelFixture([
    toolStep('call_1', 'step_tool', { step: 1 }),
    toolStep('call_2', 'step_tool', { step: 2 }),
    { chunks: [{ content: 'Should never be reached' }], finish: 'stop' },
  ]);

  try {
    const executed = [];
    await assert.rejects(
      () => runAgent({
        baseUrl: fixture.baseUrl,
        model: 'm1',
        messages: [{ role: 'user', content: 'loop' }],
        tools: [{ type: 'function', function: { name: 'step_tool', parameters: { type: 'object' } } }],
        maxSteps: 2,
        signal: new AbortController().signal,
        execute: async (req) => {
          executed.push(req);
          return 'ok';
        },
      }),
      (err) => err.code === 'max_steps_exceeded',
    );
    assert.equal(fixture.requests.length, 2);
    assert.equal(executed.length, 1);
    assert.equal(executed[0].id, 'call_1');
  } finally {
    await fixture.close();
  }
});

test('AbortSignal cancels before request, mid-stream, and between serial tool calls', async () => {
  // 1. Pre-aborted signal makes zero network requests
  let fetchCalled = 0;
  await withMockFetch(async () => {
    fetchCalled += 1;
    throw new Error('should not call fetch');
  }, async () => {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      () => runAgent({
        baseUrl: 'https://example.invalid/v1',
        model: 'm1',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        maxSteps: 3,
        signal: controller.signal,
      }),
      (err) => err.name === 'AbortError' && err.code === 'aborted',
    );
    assert.equal(fetchCalled, 0);
  });

  // 2. Abort mid-stream
  await withMockFetch(async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(
          'data: {"choices":[{"index":0,"delta":{"content":"hel"},"finish_reason":null}]}\n\n',
        ));
      },
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  }, async () => {
    const controller = new AbortController();
    let executedCount = 0;
    await assert.rejects(
      () => runAgent({
        baseUrl: 'https://example.invalid/v1',
        model: 'm1',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        maxSteps: 3,
        signal: controller.signal,
        onText: () => controller.abort(),
        execute: async () => {
          executedCount += 1;
          return 'nope';
        },
      }),
      (err) => err.name === 'AbortError' && err.code === 'aborted',
    );
    assert.equal(executedCount, 0);
  });

  // 3. Abort during first tool prevents second tool from starting
  const fixture = await createModelFixture([
    {
      chunks: [
        {
          role: 'assistant',
          tool_calls: [
            { index: 0, id: 'c1', type: 'function', function: { name: 't1', arguments: '{"n":1}' } },
            { index: 1, id: 'c2', type: 'function', function: { name: 't2', arguments: '{"n":2}' } },
          ],
        },
      ],
      finish: 'tool_calls',
    },
  ]);

  try {
    const controller = new AbortController();
    const ran = [];
    await assert.rejects(
      () => runAgent({
        baseUrl: fixture.baseUrl,
        model: 'm1',
        messages: [{ role: 'user', content: 'two tools' }],
        tools: [
          { type: 'function', function: { name: 't1', parameters: { type: 'object' } } },
          { type: 'function', function: { name: 't2', parameters: { type: 'object' } } },
        ],
        maxSteps: 3,
        signal: controller.signal,
        execute: async (call) => {
          ran.push(call.id);
          controller.abort();
          return 'partial';
        },
      }),
      (err) => err.name === 'AbortError' && err.code === 'aborted',
    );
    assert.deepEqual(ran, ['c1']);
    assert.equal(fixture.requests.length, 1);
  } finally {
    await fixture.close();
  }
});

test('non-streaming JSON rejects invalid tool calls before execution and supports omitting apiKey/tools', async () => {
  await withMockFetch(async (_url, init) => {
    assert.equal(init.headers.Authorization, undefined);
    const parsedBody = JSON.parse(init.body);
    assert.equal('tools' in parsedBody, false);
    return new Response(JSON.stringify({
      choices: [
        {
          index: 0,
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              { id: 'j1', type: 'function', function: { name: 'a', arguments: '{"ok":true}' } },
              { id: 'j2', type: 'function', function: { name: 'b', arguments: '[1,2]' } },
            ],
          },
        },
      ],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }, async () => {
    let executedCount = 0;
    await assert.rejects(
      () => runAgent({
        baseUrl: 'http://localhost:11434/v1',
        model: 'local-m',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        maxSteps: 2,
        signal: new AbortController().signal,
        execute: async () => {
          executedCount += 1;
          return 'nope';
        },
      }),
      (err) => err.code === 'invalid_tool_call',
    );
    assert.equal(executedCount, 0);
  });

  // IPv6 loopback [::1] and default maxSteps (12)
  let requestCount = 0;
  await withMockFetch(async (url) => {
    requestCount += 1;
    assert.equal(url, 'http://[::1]:8080/v1/chat/completions');
    return new Response(JSON.stringify({
      choices: [
        {
          index: 0,
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              { id: `call_${requestCount}`, type: 'function', function: { name: 'ping', arguments: '{}' } },
            ],
          },
        },
      ],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }, async () => {
    let executedCount = 0;
    await assert.rejects(
      () => runAgent({
        baseUrl: 'http://[::1]:8080/v1',
        model: 'local-m',
        messages: [{ role: 'user', content: 'loop forever' }],
        tools: [{ type: 'function', function: { name: 'ping', parameters: { type: 'object' } } }],
        signal: new AbortController().signal,
        execute: async () => {
          executedCount += 1;
          return 'pong';
        },
      }),
      (err) => err.code === 'max_steps_exceeded',
    );
    assert.equal(requestCount, 12);
    assert.equal(executedCount, 11);
  });
});

test('URL policy enforces HTTPS or loopback HTTP and blocks redirects without forwarding credentials', async () => {
  const disallowedUrls = [
    '',
    'not-a-url',
    'http://api.example.com/v1',
    'http://0.0.0.0:8080/v1',
    'http://localhost.evil.com/v1',
    'http://127.0.0.1.evil.com/v1',
    'file:///D:/HarnessMate/v1',
    'https://user:sk-secret-url-9999@api.example.com/v1',
    'https://api.example.com/v1?api_key=sk-secret-query-9999',
  ];

  for (const badUrl of disallowedUrls) {
    await assert.rejects(
      () => runAgent({
        baseUrl: badUrl,
        apiKey: 'sk-secret-url-9999',
        model: 'm1',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        maxSteps: 2,
        signal: new AbortController().signal,
      }),
      (err) => {
        assert.equal(err.code, 'invalid_config');
        assert.ok(!err.message.includes('sk-secret-url-9999'));
        assert.ok(!err.message.includes('sk-secret-query-9999'));
        return true;
      },
    );
  }

  // Allowed HTTPS endpoint (tested offline via mock fetch)
  let capturedUrl = '';
  let capturedRedirect = '';
  let capturedAuth = '';
  await withMockFetch(async (url, init) => {
    capturedUrl = url;
    capturedRedirect = init.redirect;
    capturedAuth = init.headers.Authorization;
    return new Response(
      makeChunkedStream([
        'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}\n\n',
        'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ]),
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    );
  }, async () => {
    const res = await runAgent({
      baseUrl: 'https://api.example.test/proxy/v1/',
      apiKey: 'sk-https-secret-123456',
      model: 'm1',
      messages: [{ role: 'user', content: 'ping' }],
      tools: [],
      maxSteps: 2,
      signal: new AbortController().signal,
    });
    assert.equal(res.text, 'ok');
    assert.equal(capturedUrl, 'https://api.example.test/proxy/v1/chat/completions');
    assert.equal(capturedRedirect, 'manual');
    assert.equal(capturedAuth, 'Bearer sk-https-secret-123456');
  });

  // Real loopback redirect must NOT be followed and must NOT leak Authorization header to target
  let targetHitCount = 0;
  await withLoopbackServer((req, res) => {
    targetHitCount += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  }, async ({ baseUrl: targetBaseUrl }) => {
    await withLoopbackServer((req, res) => {
      res.writeHead(307, { Location: `${targetBaseUrl}/chat/completions` });
      res.end();
    }, async ({ baseUrl: redirectBaseUrl }) => {
      await assert.rejects(
        () => runAgent({
          baseUrl: redirectBaseUrl,
          apiKey: 'sk-must-not-forward-12345',
          model: 'm1',
          messages: [{ role: 'user', content: 'hi' }],
          tools: [],
          maxSteps: 2,
          signal: new AbortController().signal,
        }),
        (err) => {
          assert.equal(err.code, 'redirect_blocked');
          assert.ok(!err.message.includes('sk-must-not-forward-12345'));
          return true;
        },
      );
      assert.equal(targetHitCount, 0);
    });
  });
});

test('error classification and secret redaction across HTTP, SSE error, network, and execute failures', async () => {
  const secretKey = 'sk-super-secret-value-987654321';

  // 1. HTTP 401 echoing apiKey in JSON body
  await withLoopbackServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      error: {
        type: 'invalid_api_key',
        message: `Incorrect API key provided: ${secretKey} (Bearer ${secretKey})`,
      },
    }));
  }, async ({ baseUrl }) => {
    await assert.rejects(
      () => runAgent({
        baseUrl,
        apiKey: secretKey,
        model: 'm1',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        maxSteps: 2,
        signal: new AbortController().signal,
      }),
      (err) => {
        assert.equal(err.code, 'auth_error');
        assert.ok(err.message.includes('invalid_api_key'));
        assert.ok(!err.message.includes(secretKey));
        return true;
      },
    );
  });

  // 2. HTTP 429 and 502 classification without leaking secret body
  for (const [status, expectedCode] of [[429, 'rate_limit'], [502, 'server_error'], [400, 'client_error']]) {
    await withLoopbackServer(async (req, res) => {
      for await (const _ of req) { /* drain */ }
      res.writeHead(status, { 'Content-Type': 'text/plain' });
      res.end(`Sensitive failure with ${secretKey}`);
    }, async ({ baseUrl }) => {
      await assert.rejects(
        () => runAgent({
          baseUrl,
          apiKey: secretKey,
          model: 'm1',
          messages: [{ role: 'user', content: 'hi' }],
          tools: [],
          maxSteps: 2,
          signal: new AbortController().signal,
        }),
        (err) => {
          assert.equal(err.code, expectedCode);
          assert.ok(!err.message.includes(secretKey));
          return true;
        },
      );
    });
  }

  // 3. SSE inline error payload echoing apiKey
  await withLoopbackServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({
      error: {
        code: 'quota_exceeded',
        message: `Key ${secretKey} failed`,
      },
    }) + '\n\n');
    res.end();
  }, async ({ baseUrl }) => {
    await assert.rejects(
      () => runAgent({
        baseUrl,
        apiKey: secretKey,
        model: 'm1',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        maxSteps: 2,
        signal: new AbortController().signal,
      }),
      (err) => {
        assert.equal(err.code, 'model_error');
        assert.ok(err.message.includes('quota_exceeded'));
        assert.ok(!err.message.includes(secretKey));
        return true;
      },
    );
  });

  // 4. Network error containing apiKey
  await withMockFetch(async () => {
    throw new TypeError(`fetch failed for Bearer ${secretKey}`);
  }, async () => {
    await assert.rejects(
      () => runAgent({
        baseUrl: 'https://api.example.test/v1',
        apiKey: secretKey,
        model: 'm1',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        maxSteps: 2,
        signal: new AbortController().signal,
      }),
      (err) => {
        assert.equal(err.code, 'network_error');
        assert.ok(!err.message.includes(secretKey));
        return true;
      },
    );
  });

  // 5. Tool execute throwing error accidentally containing apiKey
  const fixture = await createModelFixture([toolStep('call_err', 'bad_tool', { a: 1 })]);
  try {
    await assert.rejects(
      () => runAgent({
        baseUrl: fixture.baseUrl,
        apiKey: secretKey,
        model: 'm1',
        messages: [{ role: 'user', content: 'run' }],
        tools: [{ type: 'function', function: { name: 'bad_tool', parameters: { type: 'object' } } }],
        maxSteps: 2,
        signal: new AbortController().signal,
        execute: async () => {
          throw new Error(`Tool leaked ${secretKey} and Bearer custom-token-abc`);
        },
      }),
      (err) => {
        assert.ok(!err.message.includes(secretKey));
        assert.ok(!err.message.includes('custom-token-abc'));
        assert.ok(err.message.includes('[REDACTED]'));
        return true;
      },
    );
  } finally {
    await fixture.close();
  }
});
