const DEFAULT_MAX_STEPS = 12;
const MIN_MAX_STEPS = 1;
const MAX_MAX_STEPS = 40;
const MAX_ERROR_BODY_BYTES = 4096;
const SAFE_ERROR_TAG_RE = /^[a-z0-9_.-]{1,64}$/i;
const IPV4_LOOPBACK_RE = /^127\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

function createAgentError(code, message) {
  const err = new Error(message);
  err.code = code;
  if (code === 'aborted') {
    err.name = 'AbortError';
  }
  return err;
}

function sanitizeErrorText(text, apiKey) {
  let out = String(text ?? '');
  if (typeof apiKey === 'string' && apiKey.length > 0) {
    out = out.split(apiKey).join('[REDACTED]');
    try {
      const encoded = encodeURIComponent(apiKey);
      if (encoded && encoded !== apiKey) {
        out = out.split(encoded).join('[REDACTED]');
      }
    } catch {
      // Ignore encoding edge cases.
    }
  }
  out = out.replace(/\bBearer\s+[^\s,;'"`]+/gi, 'Bearer [REDACTED]');
  out = out.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]');
  out = out.replace(/\b(api[_-]?key|authorization|token)\s*[:=]\s*[^\s,;'"`]+/gi, '$1=[REDACTED]');
  return out;
}

function isLoopbackHostname(hostname) {
  const normalized = String(hostname || '').toLowerCase();
  if (normalized === 'localhost' || normalized === '[::1]' || normalized === '::1') {
    return true;
  }
  return IPV4_LOOPBACK_RE.test(normalized);
}

function resolveCompletionsUrl(baseUrl) {
  if (typeof baseUrl !== 'string' || baseUrl.trim().length === 0) {
    throw createAgentError('invalid_config', 'Invalid baseUrl: must be a non-empty URL string');
  }
  let parsed;
  try {
    parsed = new URL(baseUrl.trim());
  } catch {
    throw createAgentError('invalid_config', 'Invalid baseUrl: malformed URL');
  }
  if (parsed.username || parsed.password) {
    throw createAgentError('invalid_config', 'Invalid baseUrl: embedded credentials are not allowed');
  }
  if (parsed.search || parsed.hash) {
    throw createAgentError('invalid_config', 'Invalid baseUrl: query strings and fragments are not allowed');
  }
  if (parsed.protocol === 'https:') {
    if (!parsed.hostname) {
      throw createAgentError('invalid_config', 'Invalid baseUrl: missing hostname');
    }
  } else if (parsed.protocol === 'http:') {
    if (!isLoopbackHostname(parsed.hostname)) {
      throw createAgentError('invalid_config', 'Invalid baseUrl: plain HTTP is only allowed for loopback addresses');
    }
  } else {
    throw createAgentError('invalid_config', 'Invalid baseUrl: only HTTPS or loopback HTTP is allowed');
  }

  const basePath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${basePath}/chat/completions`;
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw createAgentError('aborted', 'Model run aborted');
  }
}

function isAbortLikeError(err, signal) {
  if (signal?.aborted) return true;
  return Boolean(err && (err.name === 'AbortError' || err.code === 'aborted' || err.code === 'ABORT_ERR'));
}

function pickNonNegativeNumber(...values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      return value;
    }
  }
  return 0;
}

function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const promptDetails = raw.prompt_tokens_details && typeof raw.prompt_tokens_details === 'object'
    ? raw.prompt_tokens_details
    : null;
  const inputDetails = raw.input_tokens_details && typeof raw.input_tokens_details === 'object'
    ? raw.input_tokens_details
    : null;
  return {
    inputTokens: pickNonNegativeNumber(raw.prompt_tokens, raw.input_tokens, raw.inputTokens),
    outputTokens: pickNonNegativeNumber(raw.completion_tokens, raw.output_tokens, raw.outputTokens),
    cachedTokens: pickNonNegativeNumber(
      promptDetails?.cached_tokens,
      inputDetails?.cached_tokens,
      raw.prompt_cache_hit_tokens,
      raw.cached_tokens,
      raw.cache_read_input_tokens,
      raw.cachedTokens,
    ),
  };
}

function extractSafeErrorTag(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const errorObj = payload.error && typeof payload.error === 'object' ? payload.error : payload;
  for (const candidate of [errorObj.code, errorObj.type]) {
    if (typeof candidate === 'string' && SAFE_ERROR_TAG_RE.test(candidate)) {
      return candidate;
    }
  }
  return null;
}

function classifyHttpError(status, safeTag) {
  const tagSuffix = safeTag ? `, ${safeTag}` : '';
  if (status >= 300 && status < 400) {
    return createAgentError(
      'redirect_blocked',
      `Model request failed (redirect_blocked): redirects are not allowed (HTTP ${status})`,
    );
  }
  if (status === 401 || status === 403) {
    return createAgentError(
      'auth_error',
      `Model request failed (auth_error): authentication or authorization rejected (HTTP ${status}${tagSuffix})`,
    );
  }
  if (status === 408) {
    return createAgentError(
      'timeout',
      `Model request failed (timeout): request timed out (HTTP ${status}${tagSuffix})`,
    );
  }
  if (status === 429) {
    return createAgentError(
      'rate_limit',
      `Model request failed (rate_limit): rate limit exceeded (HTTP ${status}${tagSuffix})`,
    );
  }
  if (status >= 400 && status < 500) {
    return createAgentError(
      'client_error',
      `Model request failed (client_error): request rejected (HTTP ${status}${tagSuffix})`,
    );
  }
  if (status >= 500 && status < 600) {
    return createAgentError(
      'server_error',
      `Model request failed (server_error): upstream server error (HTTP ${status}${tagSuffix})`,
    );
  }
  return createAgentError(
    'http_error',
    `Model request failed (http_error): unexpected status (HTTP ${status}${tagSuffix})`,
  );
}

async function readBoundedText(response, maxBytes) {
  if (!response?.body) {
    if (typeof response?.text === 'function') {
      const text = await response.text();
      return text.slice(0, maxBytes);
    }
    return '';
  }

  const decoder = new TextDecoder('utf-8');
  let out = '';
  let totalBytes = 0;

  if (typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    try {
      while (totalBytes < maxBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        const bytes = toUint8Array(value);
        const remaining = maxBytes - totalBytes;
        const slice = bytes.byteLength > remaining ? bytes.subarray(0, remaining) : bytes;
        totalBytes += slice.byteLength;
        out += decoder.decode(slice, { stream: true });
      }
      out += decoder.decode();
    } finally {
      await reader.cancel().catch(() => {});
    }
    return out;
  }

  if (typeof response.body[Symbol.asyncIterator] === 'function') {
    for await (const chunk of response.body) {
      const bytes = toUint8Array(chunk);
      const remaining = maxBytes - totalBytes;
      const slice = bytes.byteLength > remaining ? bytes.subarray(0, remaining) : bytes;
      totalBytes += slice.byteLength;
      out += decoder.decode(slice, { stream: true });
      if (totalBytes >= maxBytes) break;
    }
    out += decoder.decode();
    return out;
  }

  return '';
}

function toUint8Array(chunk) {
  if (chunk instanceof Uint8Array) return chunk;
  if (ArrayBuffer.isView(chunk)) {
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  if (chunk instanceof ArrayBuffer) {
    return new Uint8Array(chunk);
  }
  return new TextEncoder().encode(String(chunk ?? ''));
}

async function readSafeErrorTagFromResponse(response) {
  const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
  if (!contentType.includes('json')) {
    await response.body?.cancel?.().catch(() => {});
    return null;
  }
  try {
    const raw = await readBoundedText(response, MAX_ERROR_BODY_BYTES);
    const parsed = JSON.parse(raw);
    return extractSafeErrorTag(parsed);
  } catch {
    return null;
  }
}

function consumeSseLines(buffer, flush) {
  const lines = [];
  let start = 0;
  const len = buffer.length;
  for (let i = 0; i < len; i++) {
    const ch = buffer.charCodeAt(i);
    if (ch === 10) {
      lines.push(buffer.slice(start, i));
      start = i + 1;
    } else if (ch === 13) {
      if (i + 1 < len) {
        lines.push(buffer.slice(start, i));
        if (buffer.charCodeAt(i + 1) === 10) {
          i += 1;
        }
        start = i + 1;
      } else if (flush) {
        lines.push(buffer.slice(start, i));
        start = i + 1;
      } else {
        break;
      }
    }
  }
  const remainder = buffer.slice(start);
  if (flush && remainder.length > 0) {
    lines.push(remainder);
    return { lines, remainder: '' };
  }
  return { lines, remainder };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateToolCallsBatch(rawCalls, finishReason) {
  if (rawCalls.length === 0) {
    if (finishReason === 'tool_calls' || finishReason === 'function_call') {
      throw createAgentError(
        'stream_truncated',
        `Model finished with ${finishReason} but no tool calls were received`,
      );
    }
    return [];
  }
  if (finishReason !== 'tool_calls' && finishReason !== 'stop' && finishReason !== 'function_call') {
    throw createAgentError(
      'stream_truncated',
      `Model response ended with incomplete finish_reason (${String(finishReason ?? 'none')}) while tool calls were present`,
    );
  }

  const seenIds = new Set();
  const validated = [];

  for (const call of rawCalls) {
    if (!call || typeof call !== 'object') {
      throw createAgentError('invalid_tool_call', 'Malformed tool call entry');
    }
    const id = typeof call.id === 'string' ? call.id.trim() : '';
    if (!id) {
      throw createAgentError('invalid_tool_call', 'Tool call is missing a valid id');
    }
    if (seenIds.has(id)) {
      throw createAgentError('invalid_tool_call', 'Duplicate tool call id in model response');
    }
    seenIds.add(id);

    if (call.type !== undefined && call.type !== null && call.type !== '' && call.type !== 'function') {
      throw createAgentError('invalid_tool_call', 'Unsupported tool call type');
    }

    const name = typeof call.name === 'string' ? call.name.trim() : '';
    if (!name) {
      throw createAgentError('invalid_tool_call', 'Tool call is missing a valid function name');
    }

    if (typeof call.rawArguments !== 'string') {
      throw createAgentError('invalid_tool_call', 'Tool call arguments must be a JSON string');
    }

    let parsedArgs;
    try {
      parsedArgs = JSON.parse(call.rawArguments);
    } catch {
      throw createAgentError('invalid_tool_call', 'Tool call arguments are not valid JSON');
    }

    if (!isPlainObject(parsedArgs)) {
      throw createAgentError('invalid_tool_call', 'Tool call arguments must decode to a JSON object');
    }

    validated.push({
      id,
      name,
      rawArguments: call.rawArguments,
      args: parsedArgs,
    });
  }

  return validated;
}

function selectPrimaryChoice(choices) {
  if (!Array.isArray(choices) || choices.length === 0) {
    return null;
  }
  return choices.find((c) => c && c.index === 0) || choices[0] || null;
}

function parseJsonPayload(rawText, { onText }) {
  let payload;
  try {
    payload = JSON.parse(rawText);
  } catch {
    throw createAgentError('invalid_response', 'Model response is not valid JSON');
  }

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw createAgentError('invalid_response', 'Model response JSON must be an object');
  }

  if (payload.error) {
    const safeTag = extractSafeErrorTag(payload);
    throw createAgentError(
      'model_error',
      `Model returned an error payload${safeTag ? ` (${safeTag})` : ''}`,
    );
  }

  const choice = selectPrimaryChoice(payload.choices);
  if (!choice || typeof choice !== 'object') {
    throw createAgentError('invalid_response', 'Model response contains no choices');
  }

  const message = choice.message;
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    throw createAgentError('invalid_response', 'Model response choice is missing message object');
  }

  const finishReason = typeof choice.finish_reason === 'string' ? choice.finish_reason : null;
  const text = typeof message.content === 'string' ? message.content : '';

  const rawToolCalls = [];
  if (message.tool_calls !== undefined && message.tool_calls !== null) {
    if (!Array.isArray(message.tool_calls)) {
      throw createAgentError('invalid_tool_call', 'Model response tool_calls must be an array');
    }
    for (const tc of message.tool_calls) {
      if (!tc || typeof tc !== 'object') {
        throw createAgentError('invalid_tool_call', 'Malformed tool call in JSON response');
      }
      const fn = tc.function && typeof tc.function === 'object' ? tc.function : null;
      rawToolCalls.push({
        id: tc.id,
        type: tc.type,
        name: fn?.name,
        rawArguments: fn?.arguments,
      });
    }
  }

  const toolCalls = validateToolCallsBatch(rawToolCalls, finishReason);
  const usage = normalizeUsage(payload.usage);

  if (text.length > 0 && typeof onText === 'function') {
    onText(text);
  }

  return { text, toolCalls, usage };
}

function createSseParser({ onText }) {
  let buffer = '';
  let dataLines = [];
  let text = '';
  let finishReason = null;
  let usage = null;
  let sawDone = false;
  const toolMap = new Map();

  function applyChunkPayload(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw createAgentError('invalid_response', 'SSE event JSON must be an object');
    }
    if (payload.error) {
      const safeTag = extractSafeErrorTag(payload);
      throw createAgentError(
        'model_error',
        `Model stream returned an error event${safeTag ? ` (${safeTag})` : ''}`,
      );
    }

    const parsedUsage = normalizeUsage(payload.usage);
    if (parsedUsage) {
      usage = parsedUsage;
    }

    const choice = selectPrimaryChoice(payload.choices);
    if (!choice) {
      return;
    }

    if (typeof choice.finish_reason === 'string' && choice.finish_reason.length > 0) {
      finishReason = choice.finish_reason;
    }

    const delta = choice.delta;
    if (!delta || typeof delta !== 'object') {
      return;
    }

    if (typeof delta.content === 'string' && delta.content.length > 0) {
      text += delta.content;
      if (typeof onText === 'function') {
        onText(delta.content);
      }
    }

    if (delta.tool_calls !== undefined && delta.tool_calls !== null) {
      if (!Array.isArray(delta.tool_calls)) {
        throw createAgentError('invalid_tool_call', 'SSE delta.tool_calls must be an array');
      }
      for (const tc of delta.tool_calls) {
        if (!tc || typeof tc !== 'object') {
          throw createAgentError('invalid_tool_call', 'Malformed SSE tool call delta');
        }
        if (!Number.isInteger(tc.index) || tc.index < 0) {
          throw createAgentError('invalid_tool_call', 'SSE tool call delta requires a non-negative integer index');
        }
        let entry = toolMap.get(tc.index);
        if (!entry) {
          entry = { id: '', type: '', name: '', rawArguments: '' };
          toolMap.set(tc.index, entry);
        }

        if (tc.id !== undefined && tc.id !== null) {
          if (typeof tc.id !== 'string') {
            throw createAgentError('invalid_tool_call', 'SSE tool call id must be a string');
          }
          if (tc.id.length > 0) {
            if (entry.id && entry.id !== tc.id) {
              throw createAgentError('invalid_tool_call', 'Conflicting SSE tool call id for same index');
            }
            entry.id = tc.id;
          }
        }

        if (tc.type !== undefined && tc.type !== null) {
          if (typeof tc.type !== 'string') {
            throw createAgentError('invalid_tool_call', 'SSE tool call type must be a string');
          }
          if (tc.type.length > 0) {
            entry.type = tc.type;
          }
        }

        if (tc.function !== undefined && tc.function !== null) {
          if (typeof tc.function !== 'object' || Array.isArray(tc.function)) {
            throw createAgentError('invalid_tool_call', 'SSE tool call function delta must be an object');
          }
          if (tc.function.name !== undefined && tc.function.name !== null) {
            if (typeof tc.function.name !== 'string') {
              throw createAgentError('invalid_tool_call', 'SSE tool call function name must be a string');
            }
            entry.name += tc.function.name;
          }
          if (tc.function.arguments !== undefined && tc.function.arguments !== null) {
            if (typeof tc.function.arguments !== 'string') {
              throw createAgentError('invalid_tool_call', 'SSE tool call arguments delta must be a string');
            }
            entry.rawArguments += tc.function.arguments;
          }
        }
      }
    }
  }

  function dispatchEvent() {
    if (dataLines.length === 0) {
      return;
    }
    const rawData = dataLines.join('\n');
    dataLines = [];
    if (sawDone) {
      return;
    }
    if (rawData.trim() === '[DONE]') {
      sawDone = true;
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      throw createAgentError('stream_truncated', 'Malformed or truncated JSON in SSE event');
    }
    applyChunkPayload(parsed);
  }

  function processLine(line) {
    if (sawDone) {
      return;
    }
    if (line === '') {
      dispatchEvent();
      return;
    }
    if (line.startsWith(':')) {
      return;
    }
    const colonIdx = line.indexOf(':');
    let field;
    let value;
    if (colonIdx === -1) {
      field = line;
      value = '';
    } else {
      field = line.slice(0, colonIdx);
      value = line.slice(colonIdx + 1);
      if (value.startsWith(' ')) {
        value = value.slice(1);
      }
    }
    if (field === 'data') {
      dataLines.push(value);
    }
  }

  return {
    feed(chunkText) {
      if (!chunkText) return;
      buffer += chunkText;
      const { lines, remainder } = consumeSseLines(buffer, false);
      buffer = remainder;
      for (const line of lines) {
        processLine(line);
      }
    },
    finish() {
      const { lines, remainder } = consumeSseLines(buffer, true);
      buffer = remainder;
      for (const line of lines) {
        processLine(line);
      }

      if (!sawDone && dataLines.length > 0) {
        const trailing = dataLines.join('\n').trim();
        if (trailing === '[DONE]') {
          sawDone = true;
          dataLines = [];
        } else {
          throw createAgentError('stream_truncated', 'Model SSE stream ended with an incomplete event');
        }
      }

      if (!sawDone || finishReason === null) {
        throw createAgentError('stream_truncated', 'Model SSE stream ended before completion marker');
      }

      const orderedRawCalls = [...toolMap.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, entry]) => entry);

      const toolCalls = validateToolCallsBatch(orderedRawCalls, finishReason);
      return { text, toolCalls, usage };
    },
  };
}

async function readResponseStream(response, signal, onChunkText) {
  throwIfAborted(signal);
  const decoder = new TextDecoder('utf-8');

  if (!response.body) {
    if (typeof response.text === 'function') {
      const fullText = await response.text();
      throwIfAborted(signal);
      if (fullText) onChunkText(fullText);
    }
    return;
  }

  if (typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const onAbort = () => {
      reader.cancel().catch(() => {});
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      while (true) {
        throwIfAborted(signal);
        const { done, value } = await reader.read();
        throwIfAborted(signal);
        if (done) break;
        const decoded = typeof value === 'string'
          ? value
          : decoder.decode(toUint8Array(value), { stream: true });
        if (decoded) onChunkText(decoded);
      }
      const tail = decoder.decode();
      if (tail) onChunkText(tail);
    } catch (err) {
      if (isAbortLikeError(err, signal)) {
        throw createAgentError('aborted', 'Model run aborted');
      }
      if (err && typeof err.code === 'string') {
        throw err;
      }
      throw createAgentError('stream_truncated', 'Model stream connection interrupted');
    } finally {
      signal?.removeEventListener('abort', onAbort);
      await reader.cancel().catch(() => {});
    }
    return;
  }

  if (typeof response.body[Symbol.asyncIterator] === 'function') {
    try {
      for await (const chunk of response.body) {
        throwIfAborted(signal);
        const decoded = typeof chunk === 'string'
          ? chunk
          : decoder.decode(toUint8Array(chunk), { stream: true });
        if (decoded) onChunkText(decoded);
      }
      throwIfAborted(signal);
      const tail = decoder.decode();
      if (tail) onChunkText(tail);
    } catch (err) {
      if (isAbortLikeError(err, signal)) {
        throw createAgentError('aborted', 'Model run aborted');
      }
      if (err && typeof err.code === 'string') {
        throw err;
      }
      throw createAgentError('stream_truncated', 'Model stream connection interrupted');
    }
  }
}

async function parseAutoDetectedResponse(response, { signal, onText }) {
  let mode = null;
  let pending = '';
  let jsonBuffer = '';
  let sseParser = null;

  await readResponseStream(response, signal, (chunkText) => {
    if (mode === 'sse') {
      sseParser.feed(chunkText);
      return;
    }
    if (mode === 'json') {
      jsonBuffer += chunkText;
      return;
    }
    pending += chunkText;
    const trimmed = pending.trimStart();
    if (!trimmed) {
      return;
    }
    if (trimmed.startsWith('{')) {
      mode = 'json';
      jsonBuffer = pending;
      pending = '';
    } else if (trimmed.startsWith('data:') || trimmed.startsWith(':')) {
      mode = 'sse';
      sseParser = createSseParser({ onText });
      sseParser.feed(pending);
      pending = '';
    } else {
      throw createAgentError('invalid_response', 'Unsupported model response format');
    }
  });

  if (mode === 'sse') {
    return sseParser.finish();
  }
  if (mode === 'json') {
    return parseJsonPayload(jsonBuffer, { onText });
  }
  throw createAgentError('stream_truncated', 'Model returned an empty response');
}

async function executeModelRequest({ endpoint, apiKey, model, messages, tools, signal, onText }) {
  throwIfAborted(signal);

  const headers = {
    'Content-Type': 'application/json',
    'Accept': 'text/event-stream, application/json',
  };
  if (typeof apiKey === 'string' && apiKey.length > 0) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const requestBody = {
    model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (tools.length > 0) {
    requestBody.tools = tools;
  }

  let response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(requestBody),
      signal,
      redirect: 'manual',
    });
  } catch (err) {
    if (isAbortLikeError(err, signal)) {
      throw createAgentError('aborted', 'Model run aborted');
    }
    throw createAgentError('network_error', 'Model request failed (network_error): connection failed');
  }

  if (!response || typeof response.status !== 'number') {
    throw createAgentError('invalid_response', 'Model request returned an invalid response object');
  }

  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
    await response.body?.cancel?.().catch(() => {});
    throw classifyHttpError(response.status || 302, null);
  }

  if (response.status < 200 || response.status >= 300) {
    const safeTag = await readSafeErrorTagFromResponse(response);
    throw classifyHttpError(response.status, safeTag);
  }

  const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();

  if (contentType.includes('text/event-stream')) {
    const parser = createSseParser({ onText });
    await readResponseStream(response, signal, (chunkText) => {
      parser.feed(chunkText);
    });
    return parser.finish();
  }

  if (contentType.includes('application/json') || contentType.includes('+json')) {
    let rawJson = '';
    await readResponseStream(response, signal, (chunkText) => {
      rawJson += chunkText;
    });
    return parseJsonPayload(rawJson, { onText });
  }

  return parseAutoDetectedResponse(response, { signal, onText });
}

export async function runAgent({
  baseUrl,
  apiKey,
  model,
  messages,
  tools,
  execute,
  signal,
  maxSteps = DEFAULT_MAX_STEPS,
  onText,
  onUsage,
} = {}) {
  const endpoint = resolveCompletionsUrl(baseUrl);

  if (typeof model !== 'string' || model.trim().length === 0) {
    throw createAgentError('invalid_config', 'Invalid model: must be a non-empty string');
  }
  if (!Array.isArray(messages)) {
    throw createAgentError('invalid_config', 'Invalid messages: must be an array');
  }
  if (tools !== undefined && tools !== null && !Array.isArray(tools)) {
    throw createAgentError('invalid_config', 'Invalid tools: must be an array');
  }
  if (!Number.isInteger(maxSteps) || maxSteps < MIN_MAX_STEPS || maxSteps > MAX_MAX_STEPS) {
    throw createAgentError(
      'invalid_config',
      `Invalid maxSteps: must be an integer between ${MIN_MAX_STEPS} and ${MAX_MAX_STEPS}`,
    );
  }
  if (onText !== undefined && typeof onText !== 'function') {
    throw createAgentError('invalid_config', 'Invalid onText: must be a function');
  }
  if (onUsage !== undefined && typeof onUsage !== 'function') {
    throw createAgentError('invalid_config', 'Invalid onUsage: must be a function');
  }
  if (apiKey !== undefined && apiKey !== null && typeof apiKey !== 'string') {
    throw createAgentError('invalid_config', 'Invalid apiKey: must be a string');
  }

  const normalizedModel = model.trim();
  const normalizedTools = Array.isArray(tools) ? [...tools] : [];
  const history = [...messages];

  try {
    throwIfAborted(signal);

    for (let step = 0; step < maxSteps; step++) {
      throwIfAborted(signal);

      const result = await executeModelRequest({
        endpoint,
        apiKey,
        model: normalizedModel,
        messages: history,
        tools: normalizedTools,
        signal,
        onText,
      });

      throwIfAborted(signal);

      if (result.usage && typeof onUsage === 'function') {
        onUsage(result.usage);
      }

      if (result.toolCalls.length === 0) {
        history.push({
          role: 'assistant',
          content: result.text,
        });
        return {
          text: result.text,
          messages: history,
        };
      }

      if (step + 1 >= maxSteps) {
        throw createAgentError(
          'max_steps_exceeded',
          `Model run exceeded maxSteps budget (${maxSteps})`,
        );
      }

      if (typeof execute !== 'function') {
        throw createAgentError('invalid_config', 'Model requested tool execution but execute handler is missing');
      }

      const assistantMessage = {
        role: 'assistant',
        content: result.text.length > 0 ? result.text : null,
        tool_calls: result.toolCalls.map((call) => ({
          id: call.id,
          type: 'function',
          function: {
            name: call.name,
            arguments: call.rawArguments,
          },
        })),
      };

      const toolMessages = [];
      for (const call of result.toolCalls) {
        throwIfAborted(signal);
        const rawOutput = await execute({
          id: call.id,
          name: call.name,
          args: call.args,
        });
        throwIfAborted(signal);
        const content = typeof rawOutput === 'string'
          ? rawOutput
          : (rawOutput === undefined || rawOutput === null ? '' : JSON.stringify(rawOutput));
        toolMessages.push({
          role: 'tool',
          tool_call_id: call.id,
          content,
        });
      }

      history.push(assistantMessage, ...toolMessages);
    }

    throw createAgentError(
      'max_steps_exceeded',
      `Model run exceeded maxSteps budget (${maxSteps})`,
    );
  } catch (err) {
    if (isAbortLikeError(err, signal)) {
      throw createAgentError('aborted', 'Model run aborted');
    }
    const safeMessage = sanitizeErrorText(err instanceof Error ? err.message : String(err), apiKey);
    const code = err && typeof err.code === 'string' ? err.code : 'agent_error';
    throw createAgentError(code, safeMessage);
  }
}
