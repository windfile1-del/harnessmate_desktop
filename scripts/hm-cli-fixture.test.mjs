import assert from 'node:assert/strict';
import test from 'node:test';
import { createModelFixture, toolStep } from './hm-cli-fixture.mjs';

test('HM CLI local model exercises split arguments, interruption and unexpected retries', async t => {
  const args = { path: '示例.txt', content: '换行\n第二行' };
  const call = toolStep('operation-1', 'edit', args);
  const mock = await createModelFixture([
    call,
    { ...call, truncate: true },
    { chunks: [{ content: '已完成' }], usage: { prompt_tokens: 10, completion_tokens: 3 } },
    { status: 429 },
  ]);
  t.after(() => mock.close());
  const complete = async () => {
    const response = await fetch(mock.baseUrl + '/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer fixture-only' },
      body: JSON.stringify({ model: 'test', messages: [], stream: true }),
    });
    const body = await response.text();
    const lines = body.split(/\r?\n/).filter(line => line.startsWith('data: '));
    const frames = lines.filter(line => line !== 'data: [DONE]').map(line => JSON.parse(line.slice(6)));
    return { code: response.status, frames, done: lines.at(-1) === 'data: [DONE]' };
  };
  const tool = await complete();
  assert.equal(tool.done, true);
  const deltas = tool.frames.map(frame => frame.choices[0].delta);
  assert.deepEqual(JSON.parse(deltas.map(d => d.tool_calls?.[0].function.arguments).join('')), args);
  assert.equal(tool.frames.at(-1).choices[0].finish_reason, 'tool_calls');

  const truncated = await complete();
  assert.equal(truncated.done, false);
  assert.ok(truncated.frames.every(frame => frame.choices[0].finish_reason === null));
  const text = await complete();
  assert.equal(text.frames[0].choices[0].delta.content, '已完成');
  assert.equal(text.frames.at(-1).usage.completion_tokens, 3);
  assert.equal((await complete()).code, 429);
  assert.equal((await complete()).code, 409);
  assert.equal(mock.requests.length, 5);
  assert.ok(!JSON.stringify(mock.requests).includes('fixture-only'));
});
