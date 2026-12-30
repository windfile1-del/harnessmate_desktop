import crypto from 'node:crypto';
import type { GatewayProtocol } from './types.js';

export type CanonicalPart =
  | { kind: 'text'; text: string }
  | { kind: 'thinking'; text: string; signature?: string }
  | { kind: 'image'; mediaType?: string; data?: string; url?: string }
  | { kind: 'tool_call'; id: string; name: string; args: Record<string, unknown>; rawArgs: string }
  | { kind: 'tool_result'; callId: string; name?: string; text: string; isError?: boolean };

export interface CanonicalMessage {
  role: 'user' | 'assistant' | 'tool';
  parts: CanonicalPart[];
}

export interface CanonicalTool {
  name: string;
  description?: string;
  parameters: Record<string, unknown>;
}

export interface CanonicalRequest {
  model: string;
  system: string[];
  messages: CanonicalMessage[];
  tools: CanonicalTool[];
  toolChoice?: unknown;
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  stop?: string[];
  stream: boolean;
  reasoningEffort?: string;
}

export interface ExtractedUsage {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  actualModel?: string;
}

export interface CanonicalResponse {
  id: string;
  model: string;
  parts: CanonicalPart[];
  stopReason: 'stop' | 'length' | 'tool_calls' | 'content_filter';
  usage: ExtractedUsage;
}

function safeJsonParseObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return { raw };
    }
  }
  return {};
}

function stringifyTextContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const out: string[] = [];
    for (const item of content) {
      if (typeof item === 'string') out.push(item);
      else if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>;
        if (typeof obj.text === 'string') out.push(obj.text);
        else if (typeof obj.content === 'string') out.push(obj.content);
      }
    }
    return out.join('\n');
  }
  if (content == null) return '';
  return JSON.stringify(content);
}

// ═══════════════════════════════════════════════════════════════════════════
// 1. PARSE INCOMING REQUESTS -> CANONICAL IR
// ═══════════════════════════════════════════════════════════════════════════

export function parseOpenAIChatRequest(body: Record<string, unknown>): CanonicalRequest {
  const system: string[] = [];
  const messages: CanonicalMessage[] = [];
  const rawMessages = Array.isArray(body.messages) ? body.messages : [];

  for (const raw of rawMessages) {
    if (!raw || typeof raw !== 'object') continue;
    const msg = raw as Record<string, unknown>;
    const role = String(msg.role ?? 'user').toLowerCase();

    if (role === 'system' || role === 'developer') {
      const text = stringifyTextContent(msg.content).trim();
      if (text) system.push(text);
      continue;
    }

    if (role === 'tool') {
      messages.push({
        role: 'tool',
        parts: [
          {
            kind: 'tool_result',
            callId: String(msg.tool_call_id ?? msg.id ?? `call_${crypto.randomBytes(4).toString('hex')}`),
            ...(typeof msg.name === 'string' ? { name: msg.name } : {}),
            text: stringifyTextContent(msg.content),
          },
        ],
      });
      continue;
    }

    const parts: CanonicalPart[] = [];
    const reasoning = msg.reasoning_content ?? msg.reasoning;
    if (typeof reasoning === 'string' && reasoning) {
      parts.push({ kind: 'thinking', text: reasoning });
    }

    if (typeof msg.content === 'string') {
      if (msg.content) parts.push({ kind: 'text', text: msg.content });
    } else if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (!block || typeof block !== 'object') continue;
        const b = block as Record<string, unknown>;
        if (b.type === 'text' && typeof b.text === 'string') {
          parts.push({ kind: 'text', text: b.text });
        } else if (b.type === 'image_url') {
          const url = typeof b.image_url === 'string' ? b.image_url : String((b.image_url as { url?: unknown })?.url ?? '');
          if (url.startsWith('data:')) {
            const m = /^data:([^;]+);base64,(.*)$/s.exec(url);
            if (m) parts.push({ kind: 'image', mediaType: m[1], data: m[2] });
            else parts.push({ kind: 'image', url });
          } else if (url) {
            parts.push({ kind: 'image', url });
          }
        }
      }
    }

    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        if (!tc || typeof tc !== 'object') continue;
        const call = tc as Record<string, unknown>;
        const fn = (call.function ?? {}) as Record<string, unknown>;
        const rawArgs = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {});
        parts.push({
          kind: 'tool_call',
          id: String(call.id ?? `call_${crypto.randomBytes(4).toString('hex')}`),
          name: String(fn.name ?? 'tool'),
          args: safeJsonParseObject(rawArgs),
          rawArgs,
        });
      }
    }

    messages.push({
      role: role === 'assistant' ? 'assistant' : 'user',
      parts,
    });
  }

  const tools: CanonicalTool[] = [];
  if (Array.isArray(body.tools)) {
    for (const rawTool of body.tools) {
      if (!rawTool || typeof rawTool !== 'object') continue;
      const t = rawTool as Record<string, unknown>;
      const fn = (t.function ?? t) as Record<string, unknown>;
      const name = typeof fn.name === 'string' ? fn.name.trim() : '';
      if (!name) continue;
      tools.push({
        name,
        ...(typeof fn.description === 'string' ? { description: fn.description } : {}),
        parameters: safeJsonParseObject(fn.parameters),
      });
    }
  }

  const maxTokens =
    typeof body.max_completion_tokens === 'number'
      ? body.max_completion_tokens
      : typeof body.max_tokens === 'number'
        ? body.max_tokens
        : undefined;

  const stop =
    typeof body.stop === 'string'
      ? [body.stop]
      : Array.isArray(body.stop)
        ? body.stop.filter((x): x is string => typeof x === 'string')
        : undefined;

  return {
    model: String(body.model ?? ''),
    system,
    messages,
    tools,
    toolChoice: body.tool_choice,
    maxTokens,
    temperature: typeof body.temperature === 'number' ? body.temperature : undefined,
    topP: typeof body.top_p === 'number' ? body.top_p : undefined,
    stop,
    stream: Boolean(body.stream),
    reasoningEffort: typeof body.reasoning_effort === 'string' ? body.reasoning_effort : undefined,
  };
}

export function parseAnthropicMessagesRequest(body: Record<string, unknown>): CanonicalRequest {
  const system: string[] = [];
  if (typeof body.system === 'string' && body.system.trim()) {
    system.push(body.system);
  } else if (Array.isArray(body.system)) {
    for (const block of body.system) {
      if (typeof block === 'string' && block.trim()) system.push(block);
      else if (block && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string') {
        const text = (block as { text: string }).text;
        if (text.trim()) system.push(text);
      }
    }
  }

  const messages: CanonicalMessage[] = [];
  const rawMessages = Array.isArray(body.messages) ? body.messages : [];
  for (const raw of rawMessages) {
    if (!raw || typeof raw !== 'object') continue;
    const msg = raw as Record<string, unknown>;
    const role = msg.role === 'assistant' ? 'assistant' : 'user';
    const parts: CanonicalPart[] = [];

    if (typeof msg.content === 'string') {
      if (msg.content) parts.push({ kind: 'text', text: msg.content });
    } else if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (!block || typeof block !== 'object') continue;
        const b = block as Record<string, unknown>;
        if (b.type === 'text' && typeof b.text === 'string') {
          parts.push({ kind: 'text', text: b.text });
        } else if (b.type === 'thinking' && typeof b.thinking === 'string') {
          parts.push({
            kind: 'thinking',
            text: b.thinking,
            ...(typeof b.signature === 'string' ? { signature: b.signature } : {}),
          });
        } else if (b.type === 'image' && b.source && typeof b.source === 'object') {
          const src = b.source as Record<string, unknown>;
          if (src.type === 'base64' && typeof src.data === 'string') {
            parts.push({
              kind: 'image',
              mediaType: typeof src.media_type === 'string' ? src.media_type : 'image/png',
              data: src.data,
            });
          } else if (typeof src.url === 'string') {
            parts.push({ kind: 'image', url: src.url });
          }
        } else if (b.type === 'tool_use') {
          const input = safeJsonParseObject(b.input);
          parts.push({
            kind: 'tool_call',
            id: String(b.id ?? `toolu_${crypto.randomBytes(4).toString('hex')}`),
            name: String(b.name ?? 'tool'),
            args: input,
            rawArgs: JSON.stringify(input),
          });
        } else if (b.type === 'tool_result') {
          parts.push({
            kind: 'tool_result',
            callId: String(b.tool_use_id ?? `toolu_${crypto.randomBytes(4).toString('hex')}`),
            text: stringifyTextContent(b.content),
            isError: Boolean(b.is_error),
          });
        }
      }
    }

    messages.push({ role, parts });
  }

  const tools: CanonicalTool[] = [];
  if (Array.isArray(body.tools)) {
    for (const rawTool of body.tools) {
      if (!rawTool || typeof rawTool !== 'object') continue;
      const t = rawTool as Record<string, unknown>;
      const name = typeof t.name === 'string' ? t.name.trim() : '';
      if (!name) continue;
      tools.push({
        name,
        ...(typeof t.description === 'string' ? { description: t.description } : {}),
        parameters: safeJsonParseObject(t.input_schema),
      });
    }
  }

  return {
    model: String(body.model ?? ''),
    system,
    messages,
    tools,
    toolChoice: body.tool_choice,
    maxTokens: typeof body.max_tokens === 'number' ? body.max_tokens : 8192,
    temperature: typeof body.temperature === 'number' ? body.temperature : undefined,
    topP: typeof body.top_p === 'number' ? body.top_p : undefined,
    stop: Array.isArray(body.stop_sequences)
      ? body.stop_sequences.filter((x): x is string => typeof x === 'string')
      : undefined,
    stream: Boolean(body.stream),
  };
}

export function parseOpenAIResponsesRequest(body: Record<string, unknown>): CanonicalRequest {
  const system: string[] = [];
  if (typeof body.instructions === 'string' && body.instructions.trim()) {
    system.push(body.instructions);
  }
  const messages: CanonicalMessage[] = [];
  const input = body.input;

  if (typeof input === 'string') {
    messages.push({ role: 'user', parts: [{ kind: 'text', text: input }] });
  } else if (Array.isArray(input)) {
    for (const raw of input) {
      if (!raw || typeof raw !== 'object') continue;
      const item = raw as Record<string, unknown>;
      const type = String(item.type ?? 'message');

      if (type === 'function_call' || type === 'custom_tool_call') {
        const rawArgs =
          typeof item.arguments === 'string'
            ? item.arguments
            : typeof item.input === 'string'
              ? JSON.stringify({ input: item.input })
              : JSON.stringify(item.arguments ?? {});
        const callPart: CanonicalPart = {
          kind: 'tool_call',
          id: String(item.call_id ?? item.id ?? `call_${crypto.randomBytes(4).toString('hex')}`),
          name: String(item.name ?? 'tool'),
          args: safeJsonParseObject(rawArgs),
          rawArgs,
        };
        const prev = messages.at(-1);
        if (prev && prev.role === 'assistant') prev.parts.push(callPart);
        else messages.push({ role: 'assistant', parts: [callPart] });
        continue;
      }

      if (type === 'function_call_output' || type === 'custom_tool_call_output') {
        messages.push({
          role: 'tool',
          parts: [
            {
              kind: 'tool_result',
              callId: String(item.call_id ?? item.id ?? ''),
              text: stringifyTextContent(item.output),
            },
          ],
        });
        continue;
      }

      if (type === 'reasoning') {
        const summary = Array.isArray(item.summary)
          ? item.summary
              .map((s) => (s && typeof s === 'object' ? String((s as { text?: unknown }).text ?? '') : ''))
              .filter(Boolean)
              .join('\n')
          : '';
        if (summary) {
          const prev = messages.at(-1);
          if (prev && prev.role === 'assistant') prev.parts.push({ kind: 'thinking', text: summary });
          else messages.push({ role: 'assistant', parts: [{ kind: 'thinking', text: summary }] });
        }
        continue;
      }

      const role = String(item.role ?? 'user').toLowerCase();
      if (role === 'system' || role === 'developer') {
        const text = stringifyTextContent(item.content).trim();
        if (text) system.push(text);
        continue;
      }

      const parts: CanonicalPart[] = [];
      if (typeof item.content === 'string') {
        if (item.content) parts.push({ kind: 'text', text: item.content });
      } else if (Array.isArray(item.content)) {
        for (const c of item.content) {
          if (!c || typeof c !== 'object') continue;
          const b = c as Record<string, unknown>;
          if ((b.type === 'input_text' || b.type === 'output_text' || b.type === 'text') && typeof b.text === 'string') {
            parts.push({ kind: 'text', text: b.text });
          } else if (b.type === 'input_image' && typeof b.image_url === 'string') {
            const url = b.image_url;
            if (url.startsWith('data:')) {
              const m = /^data:([^;]+);base64,(.*)$/s.exec(url);
              if (m) parts.push({ kind: 'image', mediaType: m[1], data: m[2] });
              else parts.push({ kind: 'image', url });
            } else {
              parts.push({ kind: 'image', url });
            }
          }
        }
      }
      messages.push({ role: role === 'assistant' ? 'assistant' : 'user', parts });
    }
  }

  const tools: CanonicalTool[] = [];
  if (Array.isArray(body.tools)) {
    for (const rawTool of body.tools) {
      if (!rawTool || typeof rawTool !== 'object') continue;
      const t = rawTool as Record<string, unknown>;
      const name = typeof t.name === 'string' ? t.name.trim() : '';
      if (!name) continue;
      if (t.type === 'custom') {
        tools.push({
          name,
          description: typeof t.description === 'string' ? t.description : 'Free-form tool input',
          parameters: {
            type: 'object',
            properties: { input: { type: 'string', description: 'Tool input text' } },
            required: ['input'],
          },
        });
      } else {
        tools.push({
          name,
          ...(typeof t.description === 'string' ? { description: t.description } : {}),
          parameters: safeJsonParseObject(t.parameters),
        });
      }
    }
  }

  const reasoning = body.reasoning as { effort?: unknown } | undefined;
  return {
    model: String(body.model ?? ''),
    system,
    messages,
    tools,
    toolChoice: body.tool_choice,
    maxTokens: typeof body.max_output_tokens === 'number' ? body.max_output_tokens : undefined,
    temperature: typeof body.temperature === 'number' ? body.temperature : undefined,
    topP: typeof body.top_p === 'number' ? body.top_p : undefined,
    stream: Boolean(body.stream),
    reasoningEffort: typeof reasoning?.effort === 'string' ? reasoning.effort : undefined,
  };
}

export function parseGeminiRequest(model: string, body: Record<string, unknown>, stream: boolean): CanonicalRequest {
  const system: string[] = [];
  const sysInstr = (body.systemInstruction ?? body.system_instruction) as { parts?: Array<{ text?: string }> } | undefined;
  if (Array.isArray(sysInstr?.parts)) {
    const text = sysInstr.parts.map((p) => p?.text ?? '').filter(Boolean).join('\n');
    if (text) system.push(text);
  }

  const messages: CanonicalMessage[] = [];
  const contents = Array.isArray(body.contents) ? body.contents : [];
  for (const raw of contents) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as { role?: string; parts?: Array<Record<string, unknown>> };
    const role = item.role === 'model' ? 'assistant' : 'user';
    const parts: CanonicalPart[] = [];
    for (const p of item.parts ?? []) {
      if (typeof p.text === 'string') {
        if (p.thought) parts.push({ kind: 'thinking', text: p.text });
        else parts.push({ kind: 'text', text: p.text });
      } else if (p.inlineData && typeof p.inlineData === 'object') {
        const inl = p.inlineData as { mimeType?: string; data?: string };
        if (inl.data) parts.push({ kind: 'image', mediaType: inl.mimeType || 'image/png', data: inl.data });
      } else if (p.functionCall && typeof p.functionCall === 'object') {
        const fc = p.functionCall as { id?: string; name?: string; args?: Record<string, unknown> };
        const args = safeJsonParseObject(fc.args);
        parts.push({
          kind: 'tool_call',
          id: fc.id || `call_${crypto.randomBytes(4).toString('hex')}`,
          name: fc.name || 'tool',
          args,
          rawArgs: JSON.stringify(args),
        });
      } else if (p.functionResponse && typeof p.functionResponse === 'object') {
        const fr = p.functionResponse as { id?: string; name?: string; response?: unknown };
        parts.push({
          kind: 'tool_result',
          callId: fr.id || fr.name || `call_${crypto.randomBytes(4).toString('hex')}`,
          name: fr.name,
          text: typeof fr.response === 'string' ? fr.response : JSON.stringify(fr.response ?? {}),
        });
      }
    }
    messages.push({ role, parts });
  }

  const tools: CanonicalTool[] = [];
  if (Array.isArray(body.tools)) {
    for (const entry of body.tools) {
      const decls = (entry as { functionDeclarations?: Array<Record<string, unknown>> })?.functionDeclarations;
      if (!Array.isArray(decls)) continue;
      for (const d of decls) {
        if (typeof d.name !== 'string') continue;
        tools.push({
          name: d.name,
          ...(typeof d.description === 'string' ? { description: d.description } : {}),
          parameters: safeJsonParseObject(d.parameters),
        });
      }
    }
  }

  const genCfg = (body.generationConfig ?? {}) as Record<string, unknown>;
  return {
    model,
    system,
    messages,
    tools,
    maxTokens: typeof genCfg.maxOutputTokens === 'number' ? genCfg.maxOutputTokens : undefined,
    temperature: typeof genCfg.temperature === 'number' ? genCfg.temperature : undefined,
    topP: typeof genCfg.topP === 'number' ? genCfg.topP : undefined,
    stop: Array.isArray(genCfg.stopSequences)
      ? genCfg.stopSequences.filter((x): x is string => typeof x === 'string')
      : undefined,
    stream,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// 2. BUILD UPSTREAM REQUESTS FROM CANONICAL IR
// ═══════════════════════════════════════════════════════════════════════════

export function buildOpenAIChatRequest(req: CanonicalRequest, targetModel: string): Record<string, unknown> {
  const messages: Array<Record<string, unknown>> = [];

  if (req.system.length > 0) {
    messages.push({ role: 'system', content: req.system.join('\n\n') });
  }

  for (const m of req.messages) {
    const toolResults = m.parts.filter((p): p is Extract<CanonicalPart, { kind: 'tool_result' }> => p.kind === 'tool_result');
    const nonToolResults = m.parts.filter((p) => p.kind !== 'tool_result');

    if (toolResults.length > 0) {
      for (const tr of toolResults) {
        messages.push({
          role: 'tool',
          tool_call_id: tr.callId,
          content: tr.text,
        });
      }
      if (nonToolResults.length === 0) continue;
    }

    if (m.role === 'assistant') {
      const text = nonToolResults
        .filter((p): p is Extract<CanonicalPart, { kind: 'text' }> => p.kind === 'text')
        .map((p) => p.text)
        .join('');
      const thinking = nonToolResults
        .filter((p): p is Extract<CanonicalPart, { kind: 'thinking' }> => p.kind === 'thinking')
        .map((p) => p.text)
        .join('\n');
      const toolCalls = nonToolResults
        .filter((p): p is Extract<CanonicalPart, { kind: 'tool_call' }> => p.kind === 'tool_call')
        .map((tc) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments: tc.rawArgs || JSON.stringify(tc.args ?? {}),
          },
        }));

      const msg: Record<string, unknown> = {
        role: 'assistant',
        content: text || (toolCalls.length > 0 ? null : ''),
      };
      if (thinking) msg.reasoning_content = thinking;
      if (toolCalls.length > 0) msg.tool_calls = toolCalls;
      messages.push(msg);
      continue;
    }

    // User message
    const hasImages = nonToolResults.some((p) => p.kind === 'image');
    if (!hasImages) {
      const text = nonToolResults
        .filter((p): p is Extract<CanonicalPart, { kind: 'text' }> => p.kind === 'text')
        .map((p) => p.text)
        .join('\n');
      messages.push({ role: 'user', content: text });
    } else {
      const content: Array<Record<string, unknown>> = [];
      for (const p of nonToolResults) {
        if (p.kind === 'text') {
          content.push({ type: 'text', text: p.text });
        } else if (p.kind === 'image') {
          const url = p.url ?? (p.data ? `data:${p.mediaType || 'image/png'};base64,${p.data}` : '');
          if (url) content.push({ type: 'image_url', image_url: { url } });
        }
      }
      messages.push({ role: 'user', content });
    }
  }

  const out: Record<string, unknown> = {
    model: targetModel,
    messages,
    stream: req.stream,
  };
  if (req.stream) {
    out.stream_options = { include_usage: true };
  }
  if (req.tools.length > 0) {
    out.tools = req.tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        ...(t.description ? { description: t.description } : {}),
        parameters: Object.keys(t.parameters).length > 0 ? t.parameters : { type: 'object', properties: {} },
      },
    }));
  }
  if (req.maxTokens != null) out.max_tokens = req.maxTokens;
  if (req.temperature != null) out.temperature = req.temperature;
  if (req.topP != null) out.top_p = req.topP;
  if (req.stop && req.stop.length > 0) out.stop = req.stop;
  if (req.reasoningEffort) out.reasoning_effort = req.reasoningEffort;
  return out;
}

export function buildAnthropicMessagesRequest(req: CanonicalRequest, targetModel: string): Record<string, unknown> {
  const messages: Array<{ role: 'user' | 'assistant'; content: Array<Record<string, unknown>> }> = [];

  for (const m of req.messages) {
    const role: 'user' | 'assistant' = m.role === 'assistant' ? 'assistant' : 'user';
    const blocks: Array<Record<string, unknown>> = [];

    for (const p of m.parts) {
      if (p.kind === 'text' && p.text) {
        blocks.push({ type: 'text', text: p.text });
      } else if (p.kind === 'thinking' && p.text && role === 'assistant') {
        blocks.push({
          type: 'thinking',
          thinking: p.text,
          ...(p.signature ? { signature: p.signature } : {}),
        });
      } else if (p.kind === 'image') {
        if (p.data) {
          blocks.push({
            type: 'image',
            source: { type: 'base64', media_type: p.mediaType || 'image/png', data: p.data },
          });
        } else if (p.url) {
          blocks.push({ type: 'image', source: { type: 'url', url: p.url } });
        }
      } else if (p.kind === 'tool_call') {
        blocks.push({
          type: 'tool_use',
          id: p.id,
          name: p.name,
          input: p.args,
        });
      } else if (p.kind === 'tool_result') {
        blocks.push({
          type: 'tool_result',
          tool_use_id: p.callId,
          content: p.text,
          ...(p.isError ? { is_error: true } : {}),
        });
      }
    }

    if (blocks.length === 0) continue;
    const prev = messages.at(-1);
    if (prev && prev.role === role) {
      prev.content.push(...blocks);
    } else {
      messages.push({ role, content: blocks });
    }
  }

  const out: Record<string, unknown> = {
    model: targetModel,
    max_tokens: req.maxTokens ?? 8192,
    messages,
    stream: req.stream,
  };
  if (req.system.length > 0) {
    out.system = req.system.join('\n\n');
  }
  if (req.tools.length > 0) {
    out.tools = req.tools.map((t) => ({
      name: t.name,
      ...(t.description ? { description: t.description } : {}),
      input_schema: Object.keys(t.parameters).length > 0 ? t.parameters : { type: 'object', properties: {} },
    }));
  }
  if (req.temperature != null) out.temperature = req.temperature;
  if (req.topP != null) out.top_p = req.topP;
  if (req.stop && req.stop.length > 0) out.stop_sequences = req.stop;
  return out;
}

export function buildOpenAIResponsesRequest(req: CanonicalRequest, targetModel: string): Record<string, unknown> {
  const input: Array<Record<string, unknown>> = [];

  for (const m of req.messages) {
    for (const p of m.parts) {
      if (p.kind === 'tool_call') {
        input.push({
          type: 'function_call',
          call_id: p.id,
          name: p.name,
          arguments: p.rawArgs || JSON.stringify(p.args ?? {}),
        });
      } else if (p.kind === 'tool_result') {
        input.push({
          type: 'function_call_output',
          call_id: p.callId,
          output: p.text,
        });
      } else if (p.kind === 'text' && p.text) {
        input.push({
          type: 'message',
          role: m.role === 'assistant' ? 'assistant' : 'user',
          content: [{ type: m.role === 'assistant' ? 'output_text' : 'input_text', text: p.text }],
        });
      } else if (p.kind === 'image') {
        const url = p.url ?? (p.data ? `data:${p.mediaType || 'image/png'};base64,${p.data}` : '');
        if (url) {
          input.push({
            type: 'message',
            role: 'user',
            content: [{ type: 'input_image', image_url: url }],
          });
        }
      }
    }
  }

  const out: Record<string, unknown> = {
    model: targetModel,
    input,
    stream: req.stream,
  };
  if (req.system.length > 0) out.instructions = req.system.join('\n\n');
  if (req.tools.length > 0) {
    out.tools = req.tools.map((t) => ({
      type: 'function',
      name: t.name,
      ...(t.description ? { description: t.description } : {}),
      parameters: Object.keys(t.parameters).length > 0 ? t.parameters : { type: 'object', properties: {} },
    }));
  }
  if (req.maxTokens != null) out.max_output_tokens = req.maxTokens;
  if (req.temperature != null) out.temperature = req.temperature;
  if (req.topP != null) out.top_p = req.topP;
  if (req.reasoningEffort) out.reasoning = { effort: req.reasoningEffort };
  return out;
}

export function buildGeminiRequest(req: CanonicalRequest): Record<string, unknown> {
  const contents: Array<{ role: 'user' | 'model'; parts: Array<Record<string, unknown>> }> = [];

  for (const m of req.messages) {
    const role: 'user' | 'model' = m.role === 'assistant' ? 'model' : 'user';
    const parts: Array<Record<string, unknown>> = [];
    for (const p of m.parts) {
      if (p.kind === 'text' && p.text) parts.push({ text: p.text });
      else if (p.kind === 'image' && p.data) {
        parts.push({ inlineData: { mimeType: p.mediaType || 'image/png', data: p.data } });
      } else if (p.kind === 'tool_call') {
        parts.push({ functionCall: { id: p.id, name: p.name, args: p.args } });
      } else if (p.kind === 'tool_result') {
        parts.push({
          functionResponse: {
            id: p.callId,
            name: p.name || p.callId,
            response: { result: p.text, ...(p.isError ? { error: true } : {}) },
          },
        });
      }
    }
    if (parts.length > 0) contents.push({ role, parts });
  }

  const out: Record<string, unknown> = { contents };
  if (req.system.length > 0) {
    out.systemInstruction = { parts: [{ text: req.system.join('\n\n') }] };
  }
  if (req.tools.length > 0) {
    out.tools = [
      {
        functionDeclarations: req.tools.map((t) => ({
          name: t.name,
          ...(t.description ? { description: t.description } : {}),
          parameters: Object.keys(t.parameters).length > 0 ? t.parameters : { type: 'object', properties: {} },
        })),
      },
    ];
  }
  const genCfg: Record<string, unknown> = {};
  if (req.maxTokens != null) genCfg.maxOutputTokens = req.maxTokens;
  if (req.temperature != null) genCfg.temperature = req.temperature;
  if (req.topP != null) genCfg.topP = req.topP;
  if (req.stop && req.stop.length > 0) genCfg.stopSequences = req.stop;
  if (Object.keys(genCfg).length > 0) out.generationConfig = genCfg;
  return out;
}

export function parseIncomingRequest(
  protocol: GatewayProtocol,
  body: Record<string, unknown>,
  opts?: { modelOverride?: string; streamOverride?: boolean },
): CanonicalRequest {
  if (protocol === 'anthropic') return parseAnthropicMessagesRequest(body);
  if (protocol === 'responses') return parseOpenAIResponsesRequest(body);
  if (protocol === 'gemini') {
    return parseGeminiRequest(opts?.modelOverride ?? String(body.model ?? ''), body, opts?.streamOverride ?? false);
  }
  return parseOpenAIChatRequest(body);
}

export function buildUpstreamRequest(
  protocol: GatewayProtocol,
  req: CanonicalRequest,
  targetModel: string,
): Record<string, unknown> {
  if (protocol === 'anthropic') return buildAnthropicMessagesRequest(req, targetModel);
  if (protocol === 'responses') return buildOpenAIResponsesRequest(req, targetModel);
  if (protocol === 'gemini') return buildGeminiRequest(req);
  return buildOpenAIChatRequest(req, targetModel);
}

// ═══════════════════════════════════════════════════════════════════════════
// 3. PARSE NON-STREAMING UPSTREAM RESPONSE -> CANONICAL RESPONSE
// ═══════════════════════════════════════════════════════════════════════════

export function parseUpstreamResponse(
  protocol: GatewayProtocol,
  body: Record<string, unknown>,
  fallbackModel: string,
): CanonicalResponse {
  const parts: CanonicalPart[] = [];
  let stopReason: CanonicalResponse['stopReason'] = 'stop';
  let id = String(body.id ?? `gw_${crypto.randomBytes(6).toString('hex')}`);
  let model = typeof body.model === 'string' && body.model ? body.model : fallbackModel;
  const usage: ExtractedUsage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, actualModel: model };

  if (protocol === 'chat') {
    const choice = (Array.isArray(body.choices) ? body.choices[0] : null) as Record<string, unknown> | null;
    const msg = (choice?.message ?? {}) as Record<string, unknown>;
    if (typeof msg.reasoning_content === 'string' && msg.reasoning_content) {
      parts.push({ kind: 'thinking', text: msg.reasoning_content });
    }
    if (typeof msg.content === 'string' && msg.content) {
      parts.push({ kind: 'text', text: msg.content });
    }
    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        const call = tc as Record<string, unknown>;
        const fn = (call.function ?? {}) as Record<string, unknown>;
        const rawArgs = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {});
        parts.push({
          kind: 'tool_call',
          id: String(call.id ?? `call_${crypto.randomBytes(4).toString('hex')}`),
          name: String(fn.name ?? 'tool'),
          args: safeJsonParseObject(rawArgs),
          rawArgs,
        });
      }
    }
    const finish = String(choice?.finish_reason ?? 'stop');
    stopReason =
      finish === 'tool_calls' || finish === 'function_call'
        ? 'tool_calls'
        : finish === 'length'
          ? 'length'
          : finish === 'content_filter'
            ? 'content_filter'
            : 'stop';
    extractUsageFromObject('chat', body, usage);
  } else if (protocol === 'anthropic') {
    const content = Array.isArray(body.content) ? body.content : [];
    for (const b of content) {
      if (!b || typeof b !== 'object') continue;
      const block = b as Record<string, unknown>;
      if (block.type === 'text' && typeof block.text === 'string') {
        parts.push({ kind: 'text', text: block.text });
      } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
        parts.push({
          kind: 'thinking',
          text: block.thinking,
          ...(typeof block.signature === 'string' ? { signature: block.signature } : {}),
        });
      } else if (block.type === 'tool_use') {
        const args = safeJsonParseObject(block.input);
        parts.push({
          kind: 'tool_call',
          id: String(block.id ?? `toolu_${crypto.randomBytes(4).toString('hex')}`),
          name: String(block.name ?? 'tool'),
          args,
          rawArgs: JSON.stringify(args),
        });
      }
    }
    const sr = String(body.stop_reason ?? 'end_turn');
    stopReason = sr === 'tool_use' ? 'tool_calls' : sr === 'max_tokens' ? 'length' : 'stop';
    extractUsageFromObject('anthropic', body, usage);
  } else if (protocol === 'responses') {
    const output = Array.isArray(body.output) ? body.output : [];
    for (const item of output) {
      if (!item || typeof item !== 'object') continue;
      const o = item as Record<string, unknown>;
      if (o.type === 'message' && Array.isArray(o.content)) {
        for (const c of o.content) {
          if (c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string') {
            parts.push({ kind: 'text', text: (c as { text: string }).text });
          }
        }
      } else if (o.type === 'function_call') {
        const rawArgs = typeof o.arguments === 'string' ? o.arguments : JSON.stringify(o.arguments ?? {});
        parts.push({
          kind: 'tool_call',
          id: String(o.call_id ?? o.id ?? `call_${crypto.randomBytes(4).toString('hex')}`),
          name: String(o.name ?? 'tool'),
          args: safeJsonParseObject(rawArgs),
          rawArgs,
        });
        stopReason = 'tool_calls';
      }
    }
    extractUsageFromObject('responses', body, usage);
  } else if (protocol === 'gemini') {
    const cand = (Array.isArray(body.candidates) ? body.candidates[0] : null) as Record<string, unknown> | null;
    const content = (cand?.content ?? {}) as { parts?: Array<Record<string, unknown>> };
    for (const p of content.parts ?? []) {
      if (typeof p.text === 'string') {
        if (p.thought) parts.push({ kind: 'thinking', text: p.text });
        else parts.push({ kind: 'text', text: p.text });
      } else if (p.functionCall && typeof p.functionCall === 'object') {
        const fc = p.functionCall as { id?: string; name?: string; args?: Record<string, unknown> };
        const args = safeJsonParseObject(fc.args);
        parts.push({
          kind: 'tool_call',
          id: fc.id || `call_${crypto.randomBytes(4).toString('hex')}`,
          name: fc.name || 'tool',
          args,
          rawArgs: JSON.stringify(args),
        });
        stopReason = 'tool_calls';
      }
    }
    if (String(cand?.finishReason ?? '') === 'MAX_TOKENS') stopReason = 'length';
    extractUsageFromObject('gemini', body, usage);
  }

  return { id, model, parts, stopReason, usage };
}

// ═══════════════════════════════════════════════════════════════════════════
// 4. FORMAT CANONICAL RESPONSE -> CLIENT JSON OR SSE STREAM
// ═══════════════════════════════════════════════════════════════════════════

export function formatClientResponseJson(
  protocol: GatewayProtocol,
  resp: CanonicalResponse,
  clientModel: string,
): Record<string, unknown> {
  const text = resp.parts
    .filter((p): p is Extract<CanonicalPart, { kind: 'text' }> => p.kind === 'text')
    .map((p) => p.text)
    .join('');
  const thinking = resp.parts
    .filter((p): p is Extract<CanonicalPart, { kind: 'thinking' }> => p.kind === 'thinking')
    .map((p) => p.text)
    .join('\n');
  const toolCalls = resp.parts.filter(
    (p): p is Extract<CanonicalPart, { kind: 'tool_call' }> => p.kind === 'tool_call',
  );

  if (protocol === 'anthropic') {
    const content: Array<Record<string, unknown>> = [];
    for (const p of resp.parts) {
      if (p.kind === 'thinking' && p.text) {
        content.push({ type: 'thinking', thinking: p.text, ...(p.signature ? { signature: p.signature } : {}) });
      } else if (p.kind === 'text' && p.text) {
        content.push({ type: 'text', text: p.text });
      } else if (p.kind === 'tool_call') {
        content.push({ type: 'tool_use', id: p.id, name: p.name, input: p.args });
      }
    }
    if (content.length === 0) content.push({ type: 'text', text: '' });
    return {
      id: resp.id.startsWith('msg_') ? resp.id : `msg_${resp.id}`,
      type: 'message',
      role: 'assistant',
      model: clientModel,
      content,
      stop_reason: resp.stopReason === 'tool_calls' ? 'tool_use' : resp.stopReason === 'length' ? 'max_tokens' : 'end_turn',
      stop_sequence: null,
      usage: {
        input_tokens: resp.usage.inputTokens,
        output_tokens: resp.usage.outputTokens,
        ...(resp.usage.cachedTokens > 0 ? { cache_read_input_tokens: resp.usage.cachedTokens } : {}),
        ...(resp.usage.cacheWriteTokens > 0 ? { cache_creation_input_tokens: resp.usage.cacheWriteTokens } : {}),
      },
    };
  }

  if (protocol === 'responses') {
    const output: Array<Record<string, unknown>> = [];
    if (thinking) {
      output.push({
        id: `rs_${crypto.randomBytes(4).toString('hex')}`,
        type: 'reasoning',
        summary: [{ type: 'summary_text', text: thinking }],
      });
    }
    if (text || toolCalls.length === 0) {
      output.push({
        id: `msg_${crypto.randomBytes(4).toString('hex')}`,
        type: 'message',
        status: 'completed',
        role: 'assistant',
        content: [{ type: 'output_text', text, annotations: [] }],
      });
    }
    for (const tc of toolCalls) {
      output.push({
        id: `fc_${crypto.randomBytes(4).toString('hex')}`,
        type: 'function_call',
        status: 'completed',
        call_id: tc.id,
        name: tc.name,
        arguments: tc.rawArgs || JSON.stringify(tc.args ?? {}),
      });
    }
    return {
      id: resp.id.startsWith('resp_') ? resp.id : `resp_${resp.id}`,
      object: 'response',
      created_at: Math.floor(Date.now() / 1000),
      status: 'completed',
      model: clientModel,
      output,
      output_text: text,
      usage: {
        input_tokens: resp.usage.inputTokens + resp.usage.cachedTokens,
        output_tokens: resp.usage.outputTokens,
        total_tokens: resp.usage.inputTokens + resp.usage.cachedTokens + resp.usage.outputTokens,
        input_tokens_details: { cached_tokens: resp.usage.cachedTokens },
      },
    };
  }

  if (protocol === 'gemini') {
    const gParts: Array<Record<string, unknown>> = [];
    if (thinking) gParts.push({ text: thinking, thought: true });
    if (text) gParts.push({ text });
    for (const tc of toolCalls) {
      gParts.push({ functionCall: { id: tc.id, name: tc.name, args: tc.args } });
    }
    return {
      candidates: [
        {
          index: 0,
          content: { role: 'model', parts: gParts.length > 0 ? gParts : [{ text: '' }] },
          finishReason: resp.stopReason === 'length' ? 'MAX_TOKENS' : 'STOP',
        },
      ],
      usageMetadata: {
        promptTokenCount: resp.usage.inputTokens + resp.usage.cachedTokens,
        candidatesTokenCount: resp.usage.outputTokens,
        cachedContentTokenCount: resp.usage.cachedTokens,
        totalTokenCount: resp.usage.inputTokens + resp.usage.cachedTokens + resp.usage.outputTokens,
      },
      modelVersion: clientModel,
    };
  }

  // OpenAI Chat Completions
  return {
    id: resp.id.startsWith('chatcmpl-') ? resp.id : `chatcmpl-${resp.id}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: clientModel,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: text || (toolCalls.length > 0 ? null : ''),
          ...(thinking ? { reasoning_content: thinking } : {}),
          ...(toolCalls.length > 0
            ? {
                tool_calls: toolCalls.map((tc) => ({
                  id: tc.id,
                  type: 'function',
                  function: { name: tc.name, arguments: tc.rawArgs || JSON.stringify(tc.args ?? {}) },
                })),
              }
            : {}),
        },
        finish_reason: resp.stopReason === 'tool_calls' ? 'tool_calls' : resp.stopReason,
      },
    ],
    usage: {
      prompt_tokens: resp.usage.inputTokens + resp.usage.cachedTokens,
      completion_tokens: resp.usage.outputTokens,
      total_tokens: resp.usage.inputTokens + resp.usage.cachedTokens + resp.usage.outputTokens,
      prompt_tokens_details: { cached_tokens: resp.usage.cachedTokens },
    },
  };
}

/**
 * Synthesizes a valid SSE stream for the target client protocol from a CanonicalResponse.
 * Used when cross-protocol streaming translation is needed and the upstream returned a
 * complete response or we aggregated upstream stream chunks cleanly.
 */
export function formatClientResponseAsSse(
  protocol: GatewayProtocol,
  resp: CanonicalResponse,
  clientModel: string,
): string {
  const chunks: string[] = [];
  const sse = (event: string | null, data: unknown) => {
    if (event) chunks.push(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    else chunks.push(`data: ${JSON.stringify(data)}\n\n`);
  };

  if (protocol === 'anthropic') {
    const msgId = resp.id.startsWith('msg_') ? resp.id : `msg_${resp.id}`;
    sse('message_start', {
      type: 'message_start',
      message: {
        id: msgId,
        type: 'message',
        role: 'assistant',
        model: clientModel,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: resp.usage.inputTokens,
          output_tokens: 0,
          ...(resp.usage.cachedTokens > 0 ? { cache_read_input_tokens: resp.usage.cachedTokens } : {}),
          ...(resp.usage.cacheWriteTokens > 0 ? { cache_creation_input_tokens: resp.usage.cacheWriteTokens } : {}),
        },
      },
    });
    let idx = 0;
    for (const p of resp.parts) {
      if (p.kind === 'thinking' && p.text) {
        sse('content_block_start', { type: 'content_block_start', index: idx, content_block: { type: 'thinking', thinking: '' } });
        sse('content_block_delta', { type: 'content_block_delta', index: idx, delta: { type: 'thinking_delta', thinking: p.text } });
        if (p.signature) {
          sse('content_block_delta', { type: 'content_block_delta', index: idx, delta: { type: 'signature_delta', signature: p.signature } });
        }
        sse('content_block_stop', { type: 'content_block_stop', index: idx });
        idx++;
      } else if (p.kind === 'text' && p.text) {
        sse('content_block_start', { type: 'content_block_start', index: idx, content_block: { type: 'text', text: '' } });
        sse('content_block_delta', { type: 'content_block_delta', index: idx, delta: { type: 'text_delta', text: p.text } });
        sse('content_block_stop', { type: 'content_block_stop', index: idx });
        idx++;
      } else if (p.kind === 'tool_call') {
        sse('content_block_start', {
          type: 'content_block_start',
          index: idx,
          content_block: { type: 'tool_use', id: p.id, name: p.name, input: {} },
        });
        sse('content_block_delta', {
          type: 'content_block_delta',
          index: idx,
          delta: { type: 'input_json_delta', partial_json: p.rawArgs || JSON.stringify(p.args ?? {}) },
        });
        sse('content_block_stop', { type: 'content_block_stop', index: idx });
        idx++;
      }
    }
    sse('message_delta', {
      type: 'message_delta',
      delta: {
        stop_reason: resp.stopReason === 'tool_calls' ? 'tool_use' : resp.stopReason === 'length' ? 'max_tokens' : 'end_turn',
        stop_sequence: null,
      },
      usage: { output_tokens: resp.usage.outputTokens },
    });
    sse('message_stop', { type: 'message_stop' });
    return chunks.join('');
  }

  if (protocol === 'responses') {
    const formatted = formatClientResponseJson('responses', resp, clientModel);
    const respId = String(formatted.id);
    sse('response.created', {
      type: 'response.created',
      response: { ...formatted, status: 'in_progress', output: [] },
    });
    const output = (formatted.output as Array<Record<string, unknown>>) ?? [];
    for (let i = 0; i < output.length; i++) {
      const item = output[i]!;
      sse('response.output_item.added', { type: 'response.output_item.added', output_index: i, item });
      if (item.type === 'message') {
        const text = String(((item.content as Array<{ text?: string }>)?.[0]?.text) ?? '');
        if (text) {
          sse('response.output_text.delta', {
            type: 'response.output_text.delta',
            item_id: item.id,
            output_index: i,
            content_index: 0,
            delta: text,
          });
          sse('response.output_text.done', {
            type: 'response.output_text.done',
            item_id: item.id,
            output_index: i,
            content_index: 0,
            text,
          });
        }
      } else if (item.type === 'function_call') {
        sse('response.function_call_arguments.delta', {
          type: 'response.function_call_arguments.delta',
          item_id: item.id,
          output_index: i,
          delta: String(item.arguments ?? '{}'),
        });
        sse('response.function_call_arguments.done', {
          type: 'response.function_call_arguments.done',
          item_id: item.id,
          output_index: i,
          arguments: String(item.arguments ?? '{}'),
        });
      }
      sse('response.output_item.done', { type: 'response.output_item.done', output_index: i, item });
    }
    sse('response.completed', { type: 'response.completed', response: { ...formatted, id: respId, status: 'completed' } });
    return chunks.join('');
  }

  if (protocol === 'gemini') {
    sse(null, formatClientResponseJson('gemini', resp, clientModel));
    return chunks.join('');
  }

  // OpenAI Chat Completions SSE
  const cid = resp.id.startsWith('chatcmpl-') ? resp.id : `chatcmpl-${resp.id}`;
  const created = Math.floor(Date.now() / 1000);
  const text = resp.parts
    .filter((p): p is Extract<CanonicalPart, { kind: 'text' }> => p.kind === 'text')
    .map((p) => p.text)
    .join('');
  const thinking = resp.parts
    .filter((p): p is Extract<CanonicalPart, { kind: 'thinking' }> => p.kind === 'thinking')
    .map((p) => p.text)
    .join('\n');
  const toolCalls = resp.parts.filter(
    (p): p is Extract<CanonicalPart, { kind: 'tool_call' }> => p.kind === 'tool_call',
  );

  if (thinking) {
    sse(null, {
      id: cid,
      object: 'chat.completion.chunk',
      created,
      model: clientModel,
      choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: thinking }, finish_reason: null }],
    });
  }
  if (text || toolCalls.length === 0) {
    sse(null, {
      id: cid,
      object: 'chat.completion.chunk',
      created,
      model: clientModel,
      choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
    });
  }
  toolCalls.forEach((tc, index) => {
    sse(null, {
      id: cid,
      object: 'chat.completion.chunk',
      created,
      model: clientModel,
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index,
                id: tc.id,
                type: 'function',
                function: { name: tc.name, arguments: tc.rawArgs || JSON.stringify(tc.args ?? {}) },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    });
  });
  sse(null, {
    id: cid,
    object: 'chat.completion.chunk',
    created,
    model: clientModel,
    choices: [{ index: 0, delta: {}, finish_reason: resp.stopReason }],
    usage: {
      prompt_tokens: resp.usage.inputTokens + resp.usage.cachedTokens,
      completion_tokens: resp.usage.outputTokens,
      total_tokens: resp.usage.inputTokens + resp.usage.cachedTokens + resp.usage.outputTokens,
      prompt_tokens_details: { cached_tokens: resp.usage.cachedTokens },
    },
  });
  chunks.push('data: [DONE]\n\n');
  return chunks.join('');
}

// ═══════════════════════════════════════════════════════════════════════════
// 5. LIVE USAGE SNIFFER (WORKS FOR PASSTHROUGH & TRANSLATED STREAMS)
// ═══════════════════════════════════════════════════════════════════════════

export function extractUsageFromObject(
  protocol: GatewayProtocol,
  obj: Record<string, unknown>,
  target: ExtractedUsage,
): void {
  if (typeof obj.model === 'string' && obj.model) target.actualModel = obj.model;

  if (protocol === 'chat') {
    const u = obj.usage as Record<string, unknown> | undefined;
    if (!u || typeof u !== 'object') return;
    const totalIn = Number(u.prompt_tokens ?? u.input_tokens ?? 0);
    const out = Number(u.completion_tokens ?? u.output_tokens ?? 0);
    const details = (u.prompt_tokens_details ?? u.input_tokens_details) as Record<string, unknown> | undefined;
    const cached = Number(details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? u.cached_tokens ?? 0);
    if (totalIn > 0 || out > 0 || cached > 0) {
      target.cachedTokens = Math.max(0, cached);
      target.inputTokens = Math.max(0, totalIn - target.cachedTokens);
      target.outputTokens = Math.max(0, out);
    }
    return;
  }

  if (protocol === 'anthropic') {
    const msg = obj.message as Record<string, unknown> | undefined;
    if (typeof msg?.model === 'string' && msg.model) target.actualModel = msg.model;
    const u = (obj.usage ?? msg?.usage) as Record<string, unknown> | undefined;
    if (!u || typeof u !== 'object') return;
    const inp = Number(u.input_tokens ?? 0);
    const out = Number(u.output_tokens ?? 0);
    const cr = Number(u.cache_read_input_tokens ?? 0);
    const cw = Number(u.cache_creation_input_tokens ?? 0);
    if (inp > 0) target.inputTokens = inp;
    if (out > 0) target.outputTokens = out;
    if (cr > 0) target.cachedTokens = cr;
    if (cw > 0) target.cacheWriteTokens = cw;
    return;
  }

  if (protocol === 'responses') {
    const resp = (obj.response && typeof obj.response === 'object' ? obj.response : obj) as Record<string, unknown>;
    if (typeof resp.model === 'string' && resp.model) target.actualModel = resp.model;
    const u = resp.usage as Record<string, unknown> | undefined;
    if (!u || typeof u !== 'object') return;
    const totalIn = Number(u.input_tokens ?? 0);
    const out = Number(u.output_tokens ?? 0);
    const details = u.input_tokens_details as Record<string, unknown> | undefined;
    const cached = Number(details?.cached_tokens ?? 0);
    if (totalIn > 0 || out > 0 || cached > 0) {
      target.cachedTokens = Math.max(0, cached);
      target.inputTokens = Math.max(0, totalIn - target.cachedTokens);
      target.outputTokens = Math.max(0, out);
    }
    return;
  }

  if (protocol === 'gemini') {
    if (typeof obj.modelVersion === 'string' && obj.modelVersion) target.actualModel = obj.modelVersion;
    const u = obj.usageMetadata as Record<string, unknown> | undefined;
    if (!u || typeof u !== 'object') return;
    const totalIn = Number(u.promptTokenCount ?? 0);
    const out = Number(u.candidatesTokenCount ?? 0) + Number(u.thoughtsTokenCount ?? 0);
    const cached = Number(u.cachedContentTokenCount ?? 0);
    if (totalIn > 0 || out > 0 || cached > 0) {
      target.cachedTokens = Math.max(0, cached);
      target.inputTokens = Math.max(0, totalIn - target.cachedTokens);
      target.outputTokens = Math.max(0, out);
    }
  }
}

export class SseUsageSniffer {
  private buffer = '';
  readonly usage: ExtractedUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    cacheWriteTokens: 0,
  };
  firstTokenAt: number | null = null;

  constructor(private readonly protocol: GatewayProtocol) {}

  feed(chunkText: string, nowMs: number): void {
    this.buffer += chunkText;
    let idx: number;
    while ((idx = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        const parsed = JSON.parse(payload) as Record<string, unknown>;
        if (this.firstTokenAt === null && this.hasContentDelta(parsed)) {
          this.firstTokenAt = nowMs;
        }
        extractUsageFromObject(this.protocol, parsed, this.usage);
      } catch {
        // Ignore incomplete/malformed SSE lines
      }
    }
  }

  private hasContentDelta(obj: Record<string, unknown>): boolean {
    if (this.protocol === 'chat') {
      const c = (Array.isArray(obj.choices) ? obj.choices[0] : null) as { delta?: Record<string, unknown> } | null;
      return Boolean(c?.delta?.content || c?.delta?.reasoning_content || c?.delta?.tool_calls);
    }
    if (this.protocol === 'anthropic') {
      return obj.type === 'content_block_delta' || obj.type === 'content_block_start';
    }
    if (this.protocol === 'responses') {
      const t = String(obj.type ?? '');
      return t.endsWith('.delta') || t === 'response.output_item.added';
    }
    if (this.protocol === 'gemini') {
      return Array.isArray(obj.candidates) && obj.candidates.length > 0;
    }
    return false;
  }
}
