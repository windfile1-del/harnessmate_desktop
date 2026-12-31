import { PluginApiError, type PublicModelToolContent, type PublicModelToolContentResult, type PublicModelToolResult } from '@harnessmate/plugin-api';
import { canonicalImageByteLength } from './base64-image.js';

// Leave room for the RPC envelope, text, and base64 expansion under the
// isolated process's 4 MiB NDJSON limit. Never allow a plugin to choose URLs,
// external resources or image paths on behalf of the model host.
const MAX_MEDIA_BYTES = 2 * 1024 * 1024;
const MAX_TEXT_BYTES = 64 * 1024;
const MAX_PARTS = 8;

function invalid(): never {
  // A diagnostic must not echo malformed content (which may be a screenshot).
  // The tool may already have acted before the result was rejected.
  throw new PluginApiError('E_INVALID_INPUT', 'Invalid model tool content result; execution may have occurred. Verify state before retrying.');
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every(key => allowed.includes(key));
}

export function normalizeModelToolResult(value: unknown): PublicModelToolResult {
  if (typeof value === 'string') return value;
  // Pre-V4 plugins have historically been able to return ordinary JSON values;
  // preserve their legacy text conversion except for the explicit content shape.
  if (!record(value) || !Object.prototype.hasOwnProperty.call(value, 'content')) {
    return JSON.stringify(value) ?? '';
  }
  if (!onlyKeys(value, ['content', 'isError']) ||
      (value.isError !== undefined && typeof value.isError !== 'boolean') ||
      !Array.isArray(value.content) || !value.content.length || value.content.length > MAX_PARTS) invalid();

  const content: PublicModelToolContent[] = [];
  let textBytes = 0;
  let mediaBytes = 0;
  for (const part of value.content) {
    if (!record(part)) invalid();
    if (part.type === 'text') {
      if (!onlyKeys(part, ['type', 'text']) || typeof part.text !== 'string') invalid();
      textBytes += Buffer.byteLength(part.text, 'utf8');
      if (textBytes > MAX_TEXT_BYTES) invalid();
      content.push({ type: 'text', text: part.text });
      continue;
    }
    if (part.type !== 'image' || !onlyKeys(part, ['type', 'mimeType', 'data']) ||
        (part.mimeType !== 'image/png' && part.mimeType !== 'image/jpeg') ||
        typeof part.data !== 'string') invalid();
    const bytes = canonicalImageByteLength(part.data, part.mimeType, MAX_MEDIA_BYTES - mediaBytes);
    if (!bytes) invalid();
    mediaBytes += bytes;
    content.push({ type: 'image', mimeType: part.mimeType, data: part.data });
  }
  return { content, ...(value.isError === undefined ? {} : { isError: value.isError }) };
}

/** Last common boundary for MCP tool responses, including alternative peer
 * routers. Text-only tools retain their original single text block. */
export function encodeModelToolMcpResult(value: PublicModelToolResult): PublicModelToolContentResult {
  const checked = normalizeModelToolResult(value);
  return typeof checked === 'string' ? { content: [{ type: 'text', text: checked }] } : checked;
}
