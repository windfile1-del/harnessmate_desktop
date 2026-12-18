import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  HarnessInfo,
  HarnessModelInfo,
  HarnessNativeConfigBackupMeta,
  HarnessNativeConfigField,
  HarnessNativeConfigFormat,
  HarnessNativeConfigInspection,
} from '@harnessmate/protocol';
import {
  enrichHarnessModelsWithContext,
  inferCatalogModelContextSpec,
  resolveModelContextSpec,
} from './model-catalog-specs.js';

export type ScalarConfigValue = string | number | boolean | null;

interface BackupRecord extends HarnessNativeConfigBackupMeta {
  configPath: string;
  beforeContent: string | null;
}

interface FieldBinding {
  field: Omit<HarnessNativeConfigField, 'currentValue'>;
  /** Storage path or section/key descriptor depending on format */
  jsonPath?: string[];
  jsonFlatKey?: string;
  jsonStringifiedNumber?: boolean;
  tomlSection?: string | null | ((activeModelId: string | null) => string | null);
  tomlKey?: string;
  yamlKey?: string;
  /** Convert native stored value -> UI scalar value */
  fromNative?: (raw: unknown) => ScalarConfigValue;
  /** Convert UI scalar value -> native stored value (undefined deletes key) */
  toNative?: (val: ScalarConfigValue) => unknown;
}

interface HarnessNativeProfile {
  driverId: string;
  format: HarnessNativeConfigFormat;
  readonlyReason?: string;
  resolveConfigPath: (pluginSettings?: Readonly<Record<string, unknown>>) => string | null;
  fields: readonly FieldBinding[];
  readExtraModelSpecs?: (
    configPath: string | null,
    parsedObj?: Record<string, unknown>,
  ) => Map<string, { contextWindow?: number; maxOutputTokens?: number }>;
  defaultCompactPct?: number;
}

// ── Low-level atomic I/O & parsers ────────────────────────────────────────────

function writeFileAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.hm-tmp-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  try {
    fs.renameSync(tmpPath, filePath);
  } catch {
    // Fallback on cross-device or Windows lock edge cases
    fs.writeFileSync(filePath, content, 'utf8');
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
  }
}

export function stripJsonCommentsAndTrailingCommas(input: string): string {
  let out = '';
  let inString = false;
  let escape = false;
  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    const next = input[i + 1];
    if (inString) {
      out += ch;
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < input.length && input[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

function parseJsonObject(text: string): Record<string, unknown> {
  if (!text.trim()) return {};
  const parsed = JSON.parse(stripJsonCommentsAndTrailingCommas(text)) as unknown;
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

function getJsonPath(obj: Record<string, unknown>, segments: readonly string[]): unknown {
  let cur: unknown = obj;
  for (const seg of segments) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

function setJsonPath(obj: Record<string, unknown>, segments: readonly string[], value: unknown): void {
  if (segments.length === 0) return;
  let cur: Record<string, unknown> = obj;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i]!;
    const next = cur[seg];
    if (!next || typeof next !== 'object' || Array.isArray(next)) {
      cur[seg] = {};
    }
    cur = cur[seg] as Record<string, unknown>;
  }
  cur[segments[segments.length - 1]!] = value;
}

function deleteJsonPath(obj: Record<string, unknown>, segments: readonly string[]): void {
  if (segments.length === 0) return;
  const stack: Array<{ parent: Record<string, unknown>; key: string }> = [];
  let cur: Record<string, unknown> = obj;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i]!;
    const next = cur[seg];
    if (!next || typeof next !== 'object' || Array.isArray(next)) return;
    stack.push({ parent: cur, key: seg });
    cur = next as Record<string, unknown>;
  }
  delete cur[segments[segments.length - 1]!];
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    const { parent, key } = stack[i]!;
    const child = parent[key];
    if (child && typeof child === 'object' && !Array.isArray(child) && Object.keys(child).length === 0) {
      delete parent[key];
    } else {
      break;
    }
  }
}

// ── Surgical TOML reader & patcher ────────────────────────────────────────────

function normalizeTomlSectionHeader(rawHeader: string): string {
  return rawHeader.trim();
}

function parseTomlScalarLiteral(raw: string): ScalarConfigValue {
  // Strip trailing inline comment outside quotes
  let trimmed = '';
  let inQuotes = false;
  let quoteChar = '';
  let escape = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (inQuotes) {
      trimmed += ch;
      if (escape) escape = false;
      else if (ch === '\\' && quoteChar === '"') escape = true;
      else if (ch === quoteChar) inQuotes = false;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuotes = true;
      quoteChar = ch;
      trimmed += ch;
      continue;
    }
    if (ch === '#') break;
    trimmed += ch;
  }
  trimmed = trimmed.trim();
  if (!trimmed) return null;
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    if (trimmed.startsWith('"')) {
      try {
        return JSON.parse(trimmed) as string;
      } catch {
        return trimmed.slice(1, -1);
      }
    }
    return trimmed.slice(1, -1);
  }
  const num = Number(trimmed.replace(/_/g, ''));
  if (Number.isFinite(num)) return num;
  return trimmed;
}

function formatTomlScalar(value: unknown): string {
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return String(value);
  return JSON.stringify(String(value));
}

export function readTomlScalar(
  content: string,
  section: string | null,
  key: string,
): ScalarConfigValue {
  const targetSection = section ? normalizeTomlSectionHeader(section) : null;
  let currentSection: string | null = null;
  const lines = content.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const secMatch = /^\[(.+)\]\s*(?:#.*)?$/.exec(line);
    if (secMatch && !line.startsWith('[[')) {
      currentSection = normalizeTomlSectionHeader(secMatch[1]!);
      continue;
    }
    if (currentSection !== targetSection) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const k = line.slice(0, eqIdx).trim().replace(/^["']|["']$/g, '');
    if (k === key) {
      return parseTomlScalarLiteral(line.slice(eqIdx + 1));
    }
  }
  return null;
}

export function patchTomlScalars(
  content: string,
  patches: ReadonlyArray<{ section: string | null; key: string; value: unknown }>,
): string {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  let lines = content ? content.split(/\r?\n/) : [];

  for (const patch of patches) {
    const targetSection = patch.section ? normalizeTomlSectionHeader(patch.section) : null;
    let currentSection: string | null = null;
    let sectionStartIdx = -1;
    let sectionEndIdx = lines.length;
    let foundKeyIdx = -1;

    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i]!.trim();
      const secMatch = /^\[(.+)\]\s*(?:#.*)?$/.exec(trimmed);
      if (secMatch && !trimmed.startsWith('[[')) {
        const nextSec = normalizeTomlSectionHeader(secMatch[1]!);
        if (currentSection === targetSection && sectionEndIdx === lines.length) {
          sectionEndIdx = i;
        }
        currentSection = nextSec;
        if (currentSection === targetSection) {
          sectionStartIdx = i;
          sectionEndIdx = lines.length;
        }
        continue;
      }
      if (targetSection === null && sectionStartIdx === -1) {
        sectionStartIdx = 0;
      }
      if (currentSection === targetSection && trimmed && !trimmed.startsWith('#')) {
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx > 0) {
          const k = trimmed.slice(0, eqIdx).trim().replace(/^["']|["']$/g, '');
          if (k === patch.key) {
            foundKeyIdx = i;
          }
        }
      }
    }

    if (patch.value === undefined || patch.value === null) {
      if (foundKeyIdx >= 0) {
        lines.splice(foundKeyIdx, 1);
      }
      continue;
    }

    const renderedLine = `${patch.key} = ${formatTomlScalar(patch.value)}`;
    if (foundKeyIdx >= 0) {
      lines[foundKeyIdx] = renderedLine;
    } else if (targetSection === null) {
      // Insert before the first [section] header (or at end if no sections)
      const firstSecIdx = lines.findIndex((l) => /^\[.+\]/.test(l.trim()));
      const insertAt = firstSecIdx >= 0 ? firstSecIdx : lines.length;
      // Keep clean spacing before section header
      if (insertAt > 0 && lines[insertAt - 1]?.trim() === '') {
        lines.splice(insertAt - 1, 0, renderedLine);
      } else {
        lines.splice(insertAt, 0, renderedLine);
      }
    } else if (sectionStartIdx >= 0) {
      // Insert before trailing blank lines of the existing section
      let insertAt = sectionEndIdx;
      while (insertAt > sectionStartIdx + 1 && lines[insertAt - 1]?.trim() === '') {
        insertAt -= 1;
      }
      lines.splice(insertAt, 0, renderedLine);
    } else {
      // Append new section at end
      if (lines.length > 0 && lines[lines.length - 1]?.trim() !== '') {
        lines.push('');
      }
      lines.push(`[${targetSection}]`);
      lines.push(renderedLine);
    }
  }

  // Collapse excess trailing blank lines to single newline
  while (lines.length > 0 && lines[lines.length - 1]?.trim() === '') {
    lines.pop();
  }
  return lines.length > 0 ? `${lines.join(eol)}${eol}` : '';
}

// ── Surgical YAML reader & patcher ────────────────────────────────────────────

export function readYamlScalar(content: string, key: string): ScalarConfigValue {
  const lines = content.split(/\r?\n/);
  for (const rawLine of lines) {
    if (/^\s/.test(rawLine)) continue; // top-level keys only
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(trimmed);
    if (!match || match[1] !== key) continue;
    const rawVal = match[2]!.trim();
    if (!rawVal || rawVal.startsWith('#')) return null;
    const clean = parseTomlScalarLiteral(rawVal);
    return clean;
  }
  return null;
}

export function patchYamlScalars(
  content: string,
  patches: ReadonlyArray<{ key: string; value: unknown }>,
): string {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content ? content.split(/\r?\n/) : [];

  for (const patch of patches) {
    let foundIdx = -1;
    for (let i = 0; i < lines.length; i += 1) {
      const rawLine = lines[i]!;
      if (/^\s/.test(rawLine)) continue;
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const match = /^([A-Za-z0-9_.-]+)\s*:/.exec(trimmed);
      if (match && match[1] === patch.key) {
        foundIdx = i;
        break;
      }
    }

    if (patch.value === undefined || patch.value === null) {
      if (foundIdx >= 0) lines.splice(foundIdx, 1);
      continue;
    }

    const formattedVal =
      typeof patch.value === 'boolean' || typeof patch.value === 'number'
        ? String(patch.value)
        : /[:#[\]{},&*?|>!%@`'"\s]/.test(String(patch.value))
          ? JSON.stringify(String(patch.value))
          : String(patch.value);
    const rendered = `${patch.key}: ${formattedVal}`;
    if (foundIdx >= 0) {
      lines[foundIdx] = rendered;
    } else {
      lines.push(rendered);
    }
  }

  while (lines.length > 0 && lines[lines.length - 1]?.trim() === '') {
    lines.pop();
  }
  return lines.length > 0 ? `${lines.join(eol)}${eol}` : '';
}

// ── Value helpers ─────────────────────────────────────────────────────────────

const toPositiveInt = (raw: unknown): ScalarConfigValue => {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.round(raw);
  if (typeof raw === 'string' && raw.trim()) {
    const n = Number(raw.trim());
    if (Number.isFinite(n) && n > 0) return Math.round(n);
  }
  return null;
};

const toNonEmptyString = (raw: unknown): ScalarConfigValue =>
  typeof raw === 'string' && raw.trim() ? raw.trim() : null;

const toBool = (raw: unknown): ScalarConfigValue =>
  typeof raw === 'boolean' ? raw : raw === 'true' ? true : raw === 'false' ? false : null;

/** Convert 0.0-1.0 ratio in native config to 0-100 percentage for UI, and back. */
const ratioToPct = (raw: unknown): ScalarConfigValue => {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw.trim()) : NaN;
  if (!Number.isFinite(n)) return null;
  if (n > 0 && n <= 1) return Math.round(n * 100);
  if (n === 0) return 0;
  if (n > 1 && n <= 100) return Math.round(n);
  return null;
};

const pctToRatio = (val: ScalarConfigValue): unknown => {
  if (val === null || val === '') return undefined;
  const n = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(n)) return undefined;
  const clamped = Math.max(0, Math.min(99, n));
  return Number((clamped / 100).toFixed(2));
};

const toFloatVal = (raw: unknown): ScalarConfigValue => {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw.trim()) : NaN;
  return Number.isFinite(n) ? n : null;
};

function strOpt(settings: Readonly<Record<string, unknown>> | undefined, key: string): string | undefined {
  const v = settings?.[key];
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

// ── Per-Harness Native Config Profiles (All 13 Mainstream Harnesses) ──────────

const EFFORT_OPTIONS_STANDARD = [
  { value: '', label: '跟随模型默认' },
  { value: 'low', label: '低 (low)' },
  { value: 'medium', label: '中 (medium)' },
  { value: 'high', label: '高 (high)' },
  { value: 'xhigh', label: '极高 (xhigh)' },
  { value: 'max', label: '最高 (max)' },
];

const EFFORT_OPTIONS_DSH = [
  { value: '', label: '跟随默认' },
  { value: 'off', label: '关闭 (off)' },
  { value: 'low', label: '低 (low)' },
  { value: 'high', label: '高 (high)' },
  { value: 'max', label: '最高 (max)' },
];

export const NATIVE_CONFIG_PROFILES: Record<string, HarnessNativeProfile> = {
  claude: {
    driverId: 'claude',
    format: 'json',
    defaultCompactPct: 83,
    resolveConfigPath: (settings) => {
      const dir =
        strOpt(settings, 'configDir') ??
        strOpt(settings, 'homeDir') ??
        process.env.CLAUDE_CONFIG_DIR?.trim() ??
        path.join(os.homedir(), '.claude');
      return path.join(path.resolve(dir), 'settings.json');
    },
    fields: [
      {
        field: {
          key: 'model',
          nativeKey: 'model',
          label: '默认模型',
          group: 'model',
          kind: 'text',
          description: '写入 ~/.claude/settings.json 的全局默认模型标识（如 sonnet / opus / claude-sonnet-4-5）。',
          placeholder: '留空使用 Claude Code 默认模型',
        },
        jsonPath: ['model'],
        fromNative: toNonEmptyString,
      },
      {
        field: {
          key: 'effortLevel',
          nativeKey: 'effortLevel',
          label: '推理深度 (Effort)',
          group: 'model',
          kind: 'select',
          description: '控制 Claude Code 思考预算与推理强度（low / medium / high / xhigh / max）。',
          options: EFFORT_OPTIONS_STANDARD,
        },
        jsonPath: ['effortLevel'],
        fromNative: toNonEmptyString,
      },
      {
        field: {
          key: 'alwaysThinkingEnabled',
          nativeKey: 'alwaysThinkingEnabled',
          label: '默认开启深度思考',
          group: 'behavior',
          kind: 'boolean',
          description: '控制 settings.json 中的 alwaysThinkingEnabled 开关。',
          defaultValue: true,
        },
        jsonPath: ['alwaysThinkingEnabled'],
        fromNative: toBool,
      },
      {
        field: {
          key: 'contextWindow',
          nativeKey: 'env.CLAUDE_CODE_MAX_CONTEXT_TOKENS',
          label: '上下文长度覆盖',
          group: 'context',
          kind: 'number',
          unit: 'tokens',
          min: 8192,
          max: 2_000_000,
          step: 8192,
          description: '覆盖 Claude Code 识别的模型上下文窗口上限；留空则使用模型默认长度（200K / 1M）。',
          placeholder: '留空使用默认上下文长度',
        },
        jsonPath: ['env', 'CLAUDE_CODE_MAX_CONTEXT_TOKENS'],
        jsonStringifiedNumber: true,
        fromNative: toPositiveInt,
        toNative: (v) => (typeof v === 'number' && v >= 4096 ? String(Math.round(v)) : undefined),
      },
      {
        field: {
          key: 'maxOutputTokens',
          nativeKey: 'env.CLAUDE_CODE_MAX_OUTPUT_TOKENS',
          label: '单次最大输出 Token',
          group: 'model',
          kind: 'number',
          unit: 'tokens',
          min: 1024,
          max: 256_000,
          step: 1024,
          description: '限制或提升单轮回复的 max_tokens 上限（不超过模型本身上限）。',
          placeholder: '例如 32000 或 64000',
        },
        jsonPath: ['env', 'CLAUDE_CODE_MAX_OUTPUT_TOKENS'],
        jsonStringifiedNumber: true,
        fromNative: toPositiveInt,
        toNative: (v) => (typeof v === 'number' && v >= 256 ? String(Math.round(v)) : undefined),
      },
      {
        field: {
          key: 'autoCompactPct',
          nativeKey: 'env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE',
          label: '自动压缩触发阈值',
          group: 'context',
          kind: 'number',
          unit: 'percent',
          min: 20,
          max: 98,
          step: 1,
          defaultValue: 83,
          description: '上下文占用达到该百分比时提前触发 Claude Code 自动压缩（仅可提前，建议 60%–85%）。',
          placeholder: '默认约 83%',
        },
        jsonPath: ['env', 'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE'],
        jsonStringifiedNumber: true,
        fromNative: toPositiveInt,
        toNative: (v) =>
          typeof v === 'number' && v >= 1 && v <= 100 ? String(Math.round(v)) : undefined,
      },
    ],
  },

  codex: {
    driverId: 'codex',
    format: 'toml',
    defaultCompactPct: 90,
    resolveConfigPath: (settings) => {
      const dir =
        strOpt(settings, 'codexHome') ??
        strOpt(settings, 'homeDir') ??
        process.env.CODEX_HOME?.trim() ??
        path.join(os.homedir(), '.codex');
      return path.join(path.resolve(dir), 'config.toml');
    },
    fields: [
      {
        field: {
          key: 'model',
          nativeKey: 'model',
          label: '默认模型',
          group: 'model',
          kind: 'text',
          description: '写入 ~/.codex/config.toml 根级的 model 字段。',
          placeholder: '例如 gpt-5.3-codex',
        },
        tomlSection: null,
        tomlKey: 'model',
        fromNative: toNonEmptyString,
      },
      {
        field: {
          key: 'reasoningEffort',
          nativeKey: 'model_reasoning_effort',
          label: '推理深度 (Reasoning Effort)',
          group: 'model',
          kind: 'select',
          description: '控制 Codex CLI 的思考强度（low / medium / high / xhigh）。',
          options: [
            { value: '', label: '跟随模型默认' },
            { value: 'minimal', label: '极低 (minimal)' },
            { value: 'low', label: '低 (low)' },
            { value: 'medium', label: '中 (medium)' },
            { value: 'high', label: '高 (high)' },
            { value: 'xhigh', label: '极高 (xhigh)' },
          ],
        },
        tomlSection: null,
        tomlKey: 'model_reasoning_effort',
        fromNative: toNonEmptyString,
      },
      {
        field: {
          key: 'serviceTier',
          nativeKey: 'service_tier',
          label: '服务响应档位',
          group: 'behavior',
          kind: 'select',
          description: '控制 Codex CLI 请求的优先级档位（default / fast）。',
          options: [
            { value: '', label: '默认 (default)' },
            { value: 'default', label: '标准 (default)' },
            { value: 'fast', label: '极速 (fast)' },
          ],
        },
        tomlSection: null,
        tomlKey: 'service_tier',
        fromNative: toNonEmptyString,
      },
      {
        field: {
          key: 'contextWindow',
          nativeKey: 'model_context_window',
          label: '上下文长度 (Tokens)',
          group: 'context',
          kind: 'number',
          unit: 'tokens',
          min: 8192,
          max: 2_000_000,
          step: 8192,
          description: '写入 config.toml 的 model_context_window；留空则自动读取模型默认上下文长度。',
          placeholder: '留空使用模型默认长度',
        },
        tomlSection: null,
        tomlKey: 'model_context_window',
        fromNative: toPositiveInt,
        toNative: (v) => (typeof v === 'number' && v >= 4096 ? Math.round(v) : undefined),
      },
      {
        field: {
          key: 'autoCompactTokenLimit',
          nativeKey: 'model_auto_compact_token_limit',
          label: '自动压缩触发 Token 上限',
          group: 'context',
          kind: 'number',
          unit: 'tokens',
          min: 4096,
          max: 2_000_000,
          step: 4096,
          description: '达到该 Token 数量时自动触发 Codex 历史上下文压缩（建议设为上下文长度的 80%–90%）。',
          placeholder: '留空使用 Codex 默认策略（约 90%）',
        },
        tomlSection: null,
        tomlKey: 'model_auto_compact_token_limit',
        fromNative: toPositiveInt,
        toNative: (v) => (typeof v === 'number' && v >= 4096 ? Math.round(v) : undefined),
      },
    ],
  },

  deepseekharness: {
    driverId: 'deepseekharness',
    format: 'yaml',
    defaultCompactPct: 80,
    resolveConfigPath: (settings) => {
      const dir =
        strOpt(settings, 'homeDir') ??
        process.env.DSH_HOME?.trim() ??
        path.join(os.homedir(), '.dsh');
      return path.join(path.resolve(dir), 'settings.yaml');
    },
    fields: [
      {
        field: {
          key: 'model',
          nativeKey: 'model',
          label: '默认模型',
          group: 'model',
          kind: 'text',
          description: '写入 ~/.dsh/settings.yaml 的默认模型标识（如 deepseek-v4-flash / DeepSeek-V4-Pro）。',
          placeholder: '留空使用 dsh 默认模型',
        },
        yamlKey: 'model',
        fromNative: toNonEmptyString,
      },
      {
        field: {
          key: 'reasoningEffort',
          nativeKey: 'reasoning_effort',
          label: '推理深度 (Reasoning Effort)',
          group: 'model',
          kind: 'select',
          description: '设置 DeepSeek Harness 默认思考强度（off / low / high / max）。',
          options: EFFORT_OPTIONS_DSH,
        },
        yamlKey: 'reasoning_effort',
        fromNative: toNonEmptyString,
      },
      {
        field: {
          key: 'contextWindow',
          nativeKey: 'contextWindow',
          label: '上下文长度覆盖',
          group: 'context',
          kind: 'number',
          unit: 'tokens',
          min: 8192,
          max: 2_000_000,
          step: 8192,
          description: '覆盖 DeepSeek Harness 模型的上下文窗口上限；留空则按模型默认读取。',
          placeholder: '例如 131072 或 1048576',
        },
        yamlKey: 'contextWindow',
        fromNative: toPositiveInt,
        toNative: (v) => (typeof v === 'number' && v >= 4096 ? Math.round(v) : undefined),
      },
      {
        field: {
          key: 'maxOutputTokens',
          nativeKey: 'maxTokens',
          label: '最大输出 Token',
          group: 'model',
          kind: 'number',
          unit: 'tokens',
          min: 1024,
          max: 131_072,
          step: 1024,
          description: '控制单次生成的最大输出 Token 数（maxTokens）。',
          placeholder: '例如 49152 或 65536',
        },
        yamlKey: 'maxTokens',
        fromNative: toPositiveInt,
        toNative: (v) => (typeof v === 'number' && v >= 256 ? Math.round(v) : undefined),
      },
      {
        field: {
          key: 'autoCompactPct',
          nativeKey: 'autoCompactThreshold',
          label: '自动压缩触发比例',
          group: 'context',
          kind: 'number',
          unit: 'percent',
          min: 20,
          max: 98,
          step: 1,
          defaultValue: 80,
          description: '上下文占用达到该百分比时触发压缩（以小数写入 autoCompactThreshold）。',
          placeholder: '默认 80%',
        },
        yamlKey: 'autoCompactThreshold',
        fromNative: ratioToPct,
        toNative: pctToRatio,
      },
    ],
  },

  opencode: {
    driverId: 'opencode',
    format: 'jsonc',
    defaultCompactPct: 75,
    resolveConfigPath: (settings) => {
      const explicitFile = strOpt(settings, 'configFile') ?? process.env.OPENCODE_CONFIG?.trim();
      if (explicitFile) return path.resolve(explicitFile);
      const dir =
        strOpt(settings, 'configDir') ??
        strOpt(settings, 'homeDir') ??
        process.env.OPENCODE_CONFIG_DIR?.trim() ??
        (process.env.XDG_CONFIG_HOME
          ? path.join(process.env.XDG_CONFIG_HOME, 'opencode')
          : path.join(os.homedir(), '.config', 'opencode'));
      const resolvedDir = path.resolve(dir);
      const jsonc = path.join(resolvedDir, 'opencode.jsonc');
      const json = path.join(resolvedDir, 'opencode.json');
      if (fs.existsSync(json)) return json;
      if (fs.existsSync(jsonc)) return jsonc;
      return json;
    },
    readExtraModelSpecs: (_configPath, parsedObj) => {
      const specs = new Map<string, { contextWindow?: number; maxOutputTokens?: number }>();
      if (!parsedObj || typeof parsedObj.provider !== 'object' || !parsedObj.provider) return specs;
      for (const [providerKey, providerVal] of Object.entries(parsedObj.provider as Record<string, unknown>)) {
        if (!providerVal || typeof providerVal !== 'object') continue;
        const models = (providerVal as { models?: unknown }).models;
        if (!models || typeof models !== 'object' || Array.isArray(models)) continue;
        for (const [modelKey, modelVal] of Object.entries(models as Record<string, unknown>)) {
          if (!modelVal || typeof modelVal !== 'object') continue;
          const limit = (modelVal as { limit?: { context?: unknown; output?: unknown } }).limit;
          const ctx = toPositiveInt(limit?.context);
          const out = toPositiveInt(limit?.output);
          if (typeof ctx === 'number' || typeof out === 'number') {
            const fullId = modelKey.includes('/') ? modelKey : `${providerKey}/${modelKey}`;
            const entry = {
              ...(typeof ctx === 'number' ? { contextWindow: ctx } : {}),
              ...(typeof out === 'number' ? { maxOutputTokens: out } : {}),
            };
            specs.set(fullId, entry);
            specs.set(modelKey, entry);
          }
        }
      }
      return specs;
    },
    fields: [
      {
        field: {
          key: 'model',
          nativeKey: 'model',
          label: '主模型 (provider/model)',
          group: 'model',
          kind: 'text',
          description: '写入 opencode.json 的全局默认 model（格式：provider/model-id）。',
          placeholder: '例如 anthropic/claude-sonnet-4-5',
        },
        jsonPath: ['model'],
        fromNative: toNonEmptyString,
      },
      {
        field: {
          key: 'smallModel',
          nativeKey: 'small_model',
          label: '轻量/摘要模型',
          group: 'model',
          kind: 'text',
          description: '用于标题生成与轻量任务的 small_model。',
          placeholder: '例如 openai/gpt-5-mini',
        },
        jsonPath: ['small_model'],
        fromNative: toNonEmptyString,
      },
      {
        field: {
          key: 'autoCompact',
          nativeKey: 'compaction.auto',
          label: '启用自动压缩',
          group: 'context',
          kind: 'boolean',
          defaultValue: true,
          description: '控制 OpenCode 是否在达到阈值时自动压缩历史对话。',
        },
        jsonPath: ['compaction', 'auto'],
        fromNative: toBool,
      },
      {
        field: {
          key: 'autoCompactPct',
          nativeKey: 'compaction.threshold',
          label: '自动压缩触发比例',
          group: 'context',
          kind: 'number',
          unit: 'percent',
          min: 20,
          max: 98,
          step: 1,
          defaultValue: 75,
          description: '上下文占用达到该百分比时触发压缩（以 0.0–1.0 小数写入 compaction.threshold）。',
          placeholder: '默认 75%',
        },
        jsonPath: ['compaction', 'threshold'],
        fromNative: ratioToPct,
        toNative: pctToRatio,
      },
      {
        field: {
          key: 'keepTokens',
          nativeKey: 'compaction.keep.tokens',
          label: '压缩后保留最近 Token',
          group: 'context',
          kind: 'number',
          unit: 'tokens',
          min: 4000,
          max: 200_000,
          step: 2000,
          description: '执行压缩时完整保留的最近上下文 Token 数（compaction.keep.tokens）。',
          placeholder: '例如 30000',
        },
        jsonPath: ['compaction', 'keep', 'tokens'],
        fromNative: toPositiveInt,
        toNative: (v) => (typeof v === 'number' && v >= 1000 ? Math.round(v) : undefined),
      },
    ],
  },

  gemini: {
    driverId: 'gemini',
    format: 'json',
    defaultCompactPct: 50,
    resolveConfigPath: (settings) => {
      const dir =
        strOpt(settings, 'homeDir') ??
        process.env.GEMINI_CLI_HOME?.trim() ??
        path.join(os.homedir(), '.gemini');
      return path.join(path.resolve(dir), 'settings.json');
    },
    fields: [
      {
        field: {
          key: 'model',
          nativeKey: 'model.name',
          label: '默认模型',
          group: 'model',
          kind: 'text',
          description: '写入 ~/.gemini/settings.json 的 model.name。',
          placeholder: '例如 gemini-2.5-pro',
        },
        jsonPath: ['model', 'name'],
        fromNative: toNonEmptyString,
      },
      {
        field: {
          key: 'autoCompactPct',
          nativeKey: 'model.compressionThreshold',
          label: '自动压缩触发比例',
          group: 'context',
          kind: 'number',
          unit: 'percent',
          min: 10,
          max: 95,
          step: 5,
          defaultValue: 50,
          description: 'Gemini CLI 上下文压缩阈值（默认 50%，写入 model.compressionThreshold 小数 0.1–0.95）。',
          placeholder: '默认 50%',
        },
        jsonPath: ['model', 'compressionThreshold'],
        fromNative: ratioToPct,
        toNative: pctToRatio,
      },
      {
        field: {
          key: 'maxSessionTurns',
          nativeKey: 'model.maxSessionTurns',
          label: '单会话最大轮数',
          group: 'behavior',
          kind: 'number',
          unit: 'turns',
          min: 1,
          max: 500,
          step: 5,
          description: '限制单次会话最多执行的交互轮数（model.maxSessionTurns，留空不限制）。',
          placeholder: '留空不限制',
        },
        jsonPath: ['model', 'maxSessionTurns'],
        fromNative: toPositiveInt,
        toNative: (v) => (typeof v === 'number' && v >= 1 ? Math.round(v) : undefined),
      },
    ],
  },

  qwen: {
    driverId: 'qwen',
    format: 'json',
    defaultCompactPct: 85,
    resolveConfigPath: (settings) => {
      const dir =
        strOpt(settings, 'homeDir') ??
        process.env.QWEN_HOME?.trim() ??
        path.join(os.homedir(), '.qwen');
      return path.join(path.resolve(dir), 'settings.json');
    },
    fields: [
      {
        field: {
          key: 'model',
          nativeKey: 'model.name',
          label: '默认模型',
          group: 'model',
          kind: 'text',
          description: '写入 ~/.qwen/settings.json 的 model.name。',
          placeholder: '例如 qwen3-coder-plus',
        },
        jsonPath: ['model', 'name'],
        fromNative: toNonEmptyString,
      },
      {
        field: {
          key: 'compactionModel',
          nativeKey: 'compactionModel',
          label: '压缩专用轻量模型',
          group: 'model',
          kind: 'text',
          description: '执行自动上下文压缩时使用的轻量模型（compactionModel）。',
          placeholder: '例如 qwen3-coder-flash',
        },
        jsonPath: ['compactionModel'],
        fromNative: toNonEmptyString,
      },
      {
        field: {
          key: 'autoCompactPct',
          nativeKey: 'context.autoCompactThreshold',
          label: '自动压缩触发比例',
          group: 'context',
          kind: 'number',
          unit: 'percent',
          min: 15,
          max: 98,
          step: 1,
          defaultValue: 85,
          description: '上下文占用达到该比例时触发 Qwen Code 自动压缩（默认 85%，写入 0.15–0.98 小数）。',
          placeholder: '默认 85%',
        },
        jsonPath: ['context', 'autoCompactThreshold'],
        fromNative: ratioToPct,
        toNative: pctToRatio,
      },
      {
        field: {
          key: 'maxOutputTokens',
          nativeKey: 'model.maxOutputTokens',
          label: '最大输出 Token',
          group: 'model',
          kind: 'number',
          unit: 'tokens',
          min: 1024,
          max: 131_072,
          step: 1024,
          description: '限制单次生成的最大输出 Token 数。',
          placeholder: '例如 32768',
        },
        jsonPath: ['model', 'maxOutputTokens'],
        fromNative: toPositiveInt,
        toNative: (v) => (typeof v === 'number' && v >= 256 ? Math.round(v) : undefined),
      },
    ],
  },

  kimicode: {
    driverId: 'kimicode',
    format: 'toml',
    defaultCompactPct: 80,
    resolveConfigPath: (settings) => {
      const dir =
        strOpt(settings, 'homeDir') ??
        process.env.KIMI_HOME?.trim() ??
        process.env.KIMI_SHARE_DIR?.trim() ??
        path.join(os.homedir(), '.kimi');
      return path.join(path.resolve(dir), 'config.toml');
    },
    fields: [
      {
        field: {
          key: 'model',
          nativeKey: 'default_model',
          label: '默认模型别名',
          group: 'model',
          kind: 'text',
          description: '写入 ~/.kimi/config.toml 根级的 default_model。',
          placeholder: '例如 kimi-code/k3',
        },
        tomlSection: null,
        tomlKey: 'default_model',
        fromNative: toNonEmptyString,
      },
      {
        field: {
          key: 'contextWindow',
          nativeKey: '[models."<model>"].max_context_size',
          label: '当前模型上下文长度',
          group: 'context',
          kind: 'number',
          unit: 'tokens',
          min: 8192,
          max: 2_000_000,
          step: 8192,
          description: '写入当前默认模型块 [models."<model>"] 下的 max_context_size。',
          placeholder: '例如 262144 或 1048576',
        },
        tomlSection: (activeModel) => (activeModel ? `models.${JSON.stringify(activeModel)}` : 'models."default"'),
        tomlKey: 'max_context_size',
        fromNative: toPositiveInt,
        toNative: (v) => (typeof v === 'number' && v >= 4096 ? Math.round(v) : undefined),
      },
      {
        field: {
          key: 'reservedContextSize',
          nativeKey: '[loop_control].reserved_context_size',
          label: '压缩预留上下文缓冲 (Tokens)',
          group: 'context',
          kind: 'number',
          unit: 'tokens',
          min: 4096,
          max: 500_000,
          step: 4096,
          description: '剩余可用空间低于该预留值时触发 Kimi Code 压缩整理（[loop_control].reserved_context_size）。',
          placeholder: '例如 50000',
        },
        tomlSection: 'loop_control',
        tomlKey: 'reserved_context_size',
        fromNative: toPositiveInt,
        toNative: (v) => (typeof v === 'number' && v >= 1024 ? Math.round(v) : undefined),
      },
      {
        field: {
          key: 'maxStepsPerTurn',
          nativeKey: '[loop_control].max_steps_per_turn',
          label: '单轮最大工具步数',
          group: 'behavior',
          kind: 'number',
          unit: 'turns',
          min: 5,
          max: 500,
          step: 5,
          description: '单轮最多执行的工具调用循环步数（[loop_control].max_steps_per_turn）。',
          placeholder: '例如 100',
        },
        tomlSection: 'loop_control',
        tomlKey: 'max_steps_per_turn',
        fromNative: toPositiveInt,
        toNative: (v) => (typeof v === 'number' && v >= 1 ? Math.round(v) : undefined),
      },
    ],
  },

  copilot: {
    driverId: 'copilot',
    format: 'json',
    defaultCompactPct: 85,
    resolveConfigPath: (settings) => {
      const dir =
        strOpt(settings, 'homeDir') ??
        process.env.COPILOT_HOME?.trim() ??
        path.join(os.homedir(), '.copilot');
      return path.join(path.resolve(dir), 'settings.json');
    },
    fields: [
      {
        field: {
          key: 'model',
          nativeKey: 'model',
          label: '默认模型',
          group: 'model',
          kind: 'text',
          description: '写入 ~/.copilot/settings.json 的默认 model。',
          placeholder: '例如 claude-sonnet-4.5 / gpt-5',
        },
        jsonPath: ['model'],
        fromNative: toNonEmptyString,
      },
      {
        field: {
          key: 'effortLevel',
          nativeKey: 'effortLevel',
          label: '推理深度 (Effort)',
          group: 'model',
          kind: 'select',
          description: '控制 GitHub Copilot CLI 的思考深度（low / medium / high / xhigh）。',
          options: [
            { value: '', label: '跟随模型默认' },
            { value: 'low', label: '低 (low)' },
            { value: 'medium', label: '中 (medium)' },
            { value: 'high', label: '高 (high)' },
            { value: 'xhigh', label: '极高 (xhigh)' },
          ],
        },
        jsonPath: ['effortLevel'],
        fromNative: toNonEmptyString,
      },
      {
        field: {
          key: 'contextWindow',
          nativeKey: 'contextWindow',
          label: '上下文长度覆盖',
          group: 'context',
          kind: 'number',
          unit: 'tokens',
          min: 8192,
          max: 2_000_000,
          step: 8192,
          description: '在本地 settings.json 记录期望上下文预算上限；留空按模型默认读取。',
          placeholder: '留空使用模型默认长度',
        },
        jsonPath: ['contextWindow'],
        fromNative: toPositiveInt,
        toNative: (v) => (typeof v === 'number' && v >= 4096 ? Math.round(v) : undefined),
      },
      {
        field: {
          key: 'autoCompactPct',
          nativeKey: 'autoCompactThreshold',
          label: '自动压缩触发比例',
          group: 'context',
          kind: 'number',
          unit: 'percent',
          min: 20,
          max: 98,
          step: 1,
          defaultValue: 85,
          description: '上下文占用达到该比例时建议/触发压缩（以小数写入 autoCompactThreshold）。',
          placeholder: '默认 85%',
        },
        jsonPath: ['autoCompactThreshold'],
        fromNative: ratioToPct,
        toNative: pctToRatio,
      },
    ],
  },

  goose: {
    driverId: 'goose',
    format: 'yaml',
    defaultCompactPct: 80,
    resolveConfigPath: (settings) => {
      const dir =
        strOpt(settings, 'configDir') ??
        strOpt(settings, 'homeDir') ??
        process.env.GOOSE_CONFIG_DIR?.trim() ??
        (process.env.XDG_CONFIG_HOME
          ? path.join(process.env.XDG_CONFIG_HOME, 'goose')
          : path.join(os.homedir(), '.config', 'goose'));
      return path.join(path.resolve(dir), 'config.yaml');
    },
    fields: [
      {
        field: {
          key: 'provider',
          nativeKey: 'GOOSE_PROVIDER',
          label: '默认模型提供商',
          group: 'model',
          kind: 'text',
          description: '写入 ~/.config/goose/config.yaml 的 GOOSE_PROVIDER（如 anthropic / openai / ollama）。',
          placeholder: '例如 anthropic',
        },
        yamlKey: 'GOOSE_PROVIDER',
        fromNative: toNonEmptyString,
      },
      {
        field: {
          key: 'model',
          nativeKey: 'GOOSE_MODEL',
          label: '默认模型',
          group: 'model',
          kind: 'text',
          description: '写入 config.yaml 的 GOOSE_MODEL。',
          placeholder: '例如 claude-sonnet-4-5',
        },
        yamlKey: 'GOOSE_MODEL',
        fromNative: toNonEmptyString,
      },
      {
        field: {
          key: 'leadModel',
          nativeKey: 'GOOSE_LEAD_MODEL',
          label: '规划/主导模型',
          group: 'model',
          kind: 'text',
          description: '可选：规划阶段使用的 GOOSE_LEAD_MODEL。',
          placeholder: '例如 claude-opus-4',
        },
        yamlKey: 'GOOSE_LEAD_MODEL',
        fromNative: toNonEmptyString,
      },
      {
        field: {
          key: 'temperature',
          nativeKey: 'GOOSE_TEMPERATURE',
          label: '采样温度 (Temperature)',
          group: 'model',
          kind: 'number',
          min: 0,
          max: 2,
          step: 0.1,
          description: '控制 Goose 生成随机性（0.0–2.0，留空遵循模型默认）。',
          placeholder: '例如 0.2',
        },
        yamlKey: 'GOOSE_TEMPERATURE',
        fromNative: toFloatVal,
        toNative: (v) => (typeof v === 'number' && v >= 0 && v <= 2 ? Number(v.toFixed(2)) : undefined),
      },
      {
        field: {
          key: 'contextWindow',
          nativeKey: 'GOOSE_CONTEXT_LIMIT',
          label: '上下文长度覆盖 (Tokens)',
          group: 'context',
          kind: 'number',
          unit: 'tokens',
          min: 8192,
          max: 2_000_000,
          step: 8192,
          description: '写入 GOOSE_CONTEXT_LIMIT，用于为自定义或本地模型（如 Ollama）显式声明真实上下文窗口。',
          placeholder: '例如 262144',
        },
        yamlKey: 'GOOSE_CONTEXT_LIMIT',
        fromNative: toPositiveInt,
        toNative: (v) => (typeof v === 'number' && v >= 4096 ? Math.round(v) : undefined),
      },
      {
        field: {
          key: 'autoCompactPct',
          nativeKey: 'GOOSE_AUTO_COMPACT_THRESHOLD',
          label: '自动压缩触发比例（0 禁用）',
          group: 'context',
          kind: 'number',
          unit: 'percent',
          min: 0,
          max: 98,
          step: 1,
          defaultValue: 80,
          description: '写入 GOOSE_AUTO_COMPACT_THRESHOLD（0.0 表示禁用自动压缩，0.8 表示 80% 时触发）。',
          placeholder: '默认 80%（填 0 关闭）',
        },
        yamlKey: 'GOOSE_AUTO_COMPACT_THRESHOLD',
        fromNative: ratioToPct,
        toNative: pctToRatio,
      },
    ],
  },

  kiro: {
    driverId: 'kiro',
    format: 'json',
    defaultCompactPct: 80,
    resolveConfigPath: (settings) => {
      const dir =
        strOpt(settings, 'homeDir') ??
        process.env.KIRO_HOME?.trim() ??
        path.join(os.homedir(), '.kiro');
      return path.join(path.resolve(dir), 'settings', 'cli.json');
    },
    fields: [
      {
        field: {
          key: 'model',
          nativeKey: 'chat.defaultModel',
          label: '默认模型',
          group: 'model',
          kind: 'text',
          description: '写入 ~/.kiro/settings/cli.json 的 chat.defaultModel（扁平点号键）。',
          placeholder: '例如 claude-sonnet-4',
        },
        jsonFlatKey: 'chat.defaultModel',
        fromNative: toNonEmptyString,
      },
      {
        field: {
          key: 'enableThinking',
          nativeKey: 'chat.enableThinking',
          label: '启用思考模式',
          group: 'behavior',
          kind: 'boolean',
          defaultValue: true,
          description: '控制 Kiro CLI 的 chat.enableThinking 开关。',
        },
        jsonFlatKey: 'chat.enableThinking',
        fromNative: toBool,
      },
      {
        field: {
          key: 'disableAutoCompaction',
          nativeKey: 'chat.disableAutoCompaction',
          label: '禁用自动压缩',
          group: 'context',
          kind: 'boolean',
          defaultValue: false,
          description: '开启后将关闭 Kiro CLI 的自动上下文压缩（chat.disableAutoCompaction）。',
        },
        jsonFlatKey: 'chat.disableAutoCompaction',
        fromNative: toBool,
      },
      {
        field: {
          key: 'autoCompactPct',
          nativeKey: 'compaction.autoCompactionThreshold',
          label: '自动压缩触发比例',
          group: 'context',
          kind: 'number',
          unit: 'percent',
          min: 10,
          max: 98,
          step: 1,
          defaultValue: 80,
          description: '写入 compaction.autoCompactionThreshold（整数百分比，默认 80）。',
          placeholder: '默认 80%',
        },
        jsonFlatKey: 'compaction.autoCompactionThreshold',
        fromNative: toPositiveInt,
        toNative: (v) => (typeof v === 'number' && v >= 10 && v <= 99 ? Math.round(v) : undefined),
      },
    ],
  },

  zcode: {
    driverId: 'zcode',
    format: 'json',
    defaultCompactPct: 80,
    resolveConfigPath: (settings) => {
      const dir =
        strOpt(settings, 'homeDir') ??
        process.env.ZCODE_HOME?.trim() ??
        path.join(os.homedir(), '.zcode');
      return path.join(path.resolve(dir), 'v2', 'config.json');
    },
    fields: [
      {
        field: {
          key: 'model',
          nativeKey: 'defaultModel',
          label: '默认模型',
          group: 'model',
          kind: 'text',
          description: '写入 ~/.zcode/v2/config.json 的 defaultModel。',
          placeholder: '例如 glm-5.4',
        },
        jsonPath: ['defaultModel'],
        fromNative: toNonEmptyString,
      },
      {
        field: {
          key: 'contextWindow',
          nativeKey: 'contextWindow',
          label: '上下文长度覆盖',
          group: 'context',
          kind: 'number',
          unit: 'tokens',
          min: 8192,
          max: 2_000_000,
          step: 8192,
          description: '在 ZCode 配置中指定上下文窗口上限；留空按模型默认长度读取。',
          placeholder: '例如 200000',
        },
        jsonPath: ['contextWindow'],
        fromNative: toPositiveInt,
        toNative: (v) => (typeof v === 'number' && v >= 4096 ? Math.round(v) : undefined),
      },
      {
        field: {
          key: 'maxOutputTokens',
          nativeKey: 'maxOutputTokens',
          label: '最大输出 Token',
          group: 'model',
          kind: 'number',
          unit: 'tokens',
          min: 1024,
          max: 131_072,
          step: 1024,
          description: '控制 ZCode 单次回复最大输出 Token 数。',
          placeholder: '例如 32768',
        },
        jsonPath: ['maxOutputTokens'],
        fromNative: toPositiveInt,
        toNative: (v) => (typeof v === 'number' && v >= 256 ? Math.round(v) : undefined),
      },
      {
        field: {
          key: 'autoCompactPct',
          nativeKey: 'autoCompactThreshold',
          label: '自动压缩触发比例',
          group: 'context',
          kind: 'number',
          unit: 'percent',
          min: 20,
          max: 98,
          step: 1,
          defaultValue: 80,
          description: '上下文占用达到该百分比时触发压缩（以小数写入 autoCompactThreshold）。',
          placeholder: '默认 80%',
        },
        jsonPath: ['autoCompactThreshold'],
        fromNative: ratioToPct,
        toNative: pctToRatio,
      },
    ],
  },

  codebuddy: {
    driverId: 'codebuddy',
    format: 'json',
    defaultCompactPct: 80,
    resolveConfigPath: (settings) => {
      const dir =
        strOpt(settings, 'homeDir') ??
        process.env.CODEBUDDY_CONFIG_DIR?.trim() ??
        path.join(os.homedir(), '.codebuddy');
      return path.join(path.resolve(dir), 'settings.json');
    },
    readExtraModelSpecs: (configPath) => {
      const specs = new Map<string, { contextWindow?: number; maxOutputTokens?: number }>();
      if (!configPath) return specs;
      const modelsPath = path.join(path.dirname(configPath), 'models.json');
      if (!fs.existsSync(modelsPath)) return specs;
      try {
        const parsed = JSON.parse(fs.readFileSync(modelsPath, 'utf8')) as unknown;
        const list = Array.isArray(parsed)
          ? parsed
          : parsed && typeof parsed === 'object' && Array.isArray((parsed as { models?: unknown }).models)
            ? (parsed as { models: unknown[] }).models
            : [];
        for (const item of list) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as Record<string, unknown>;
          const id = typeof rec.id === 'string' ? rec.id : typeof rec.name === 'string' ? rec.name : '';
          if (!id) continue;
          const ctx = toPositiveInt(rec.contextWindow ?? rec.context_window ?? rec.maxContextTokens);
          const out = toPositiveInt(rec.maxOutputTokens ?? rec.maxTokens ?? rec.max_output_tokens);
          if (typeof ctx === 'number' || typeof out === 'number') {
            specs.set(id, {
              ...(typeof ctx === 'number' ? { contextWindow: ctx } : {}),
              ...(typeof out === 'number' ? { maxOutputTokens: out } : {}),
            });
          }
        }
      } catch {
        // ignore
      }
      return specs;
    },
    fields: [
      {
        field: {
          key: 'model',
          nativeKey: 'model',
          label: '默认模型',
          group: 'model',
          kind: 'text',
          description: '写入 ~/.codebuddy/settings.json 的默认 model。',
          placeholder: '例如 hunyuan-turbos-latest',
        },
        jsonPath: ['model'],
        fromNative: toNonEmptyString,
      },
      {
        field: {
          key: 'contextWindow',
          nativeKey: 'contextWindow',
          label: '上下文长度覆盖',
          group: 'context',
          kind: 'number',
          unit: 'tokens',
          min: 8192,
          max: 2_000_000,
          step: 8192,
          description: '覆盖 CodeBuddy 模型上下文窗口上限；留空优先使用 models.json 或模型默认长度。',
          placeholder: '例如 256000',
        },
        jsonPath: ['contextWindow'],
        fromNative: toPositiveInt,
        toNative: (v) => (typeof v === 'number' && v >= 4096 ? Math.round(v) : undefined),
      },
      {
        field: {
          key: 'maxOutputTokens',
          nativeKey: 'maxOutputTokens',
          label: '最大输出 Token',
          group: 'model',
          kind: 'number',
          unit: 'tokens',
          min: 1024,
          max: 131_072,
          step: 1024,
          description: '限制单次生成的最大输出 Token 数。',
          placeholder: '例如 32768',
        },
        jsonPath: ['maxOutputTokens'],
        fromNative: toPositiveInt,
        toNative: (v) => (typeof v === 'number' && v >= 256 ? Math.round(v) : undefined),
      },
      {
        field: {
          key: 'autoCompactPct',
          nativeKey: 'autoCompactThreshold',
          label: '自动压缩触发比例',
          group: 'context',
          kind: 'number',
          unit: 'percent',
          min: 20,
          max: 98,
          step: 1,
          defaultValue: 80,
          description: '上下文占用达到该百分比时触发压缩（以小数写入 autoCompactThreshold）。',
          placeholder: '默认 80%',
        },
        jsonPath: ['autoCompactThreshold'],
        fromNative: ratioToPct,
        toNative: pctToRatio,
      },
    ],
  },

  agy: {
    driverId: 'agy',
    format: 'readonly',
    defaultCompactPct: 80,
    readonlyReason:
      'Antigravity (AGY) 遵循官方客户端合规边界，不直接改写内部二进制配置或凭据文件；模型上下文长度由 AGY 实时探测与模型目录自动识别，压缩策略由 HarnessMate 上下文压缩插件管理。',
    resolveConfigPath: () => null,
    fields: [],
  },
};

// ── Backup Manager ────────────────────────────────────────────────────────────

function sanitizeBackupDirName(harnessId: string): string {
  return harnessId.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'default';
}

function getBackupDir(dataDir: string, harnessId: string): string {
  return path.join(dataDir, 'native-config-backups', sanitizeBackupDirName(harnessId));
}

function listBackupRecords(dataDir: string, harnessId: string): BackupRecord[] {
  const dir = getBackupDir(dataDir, harnessId);
  if (!fs.existsSync(dir)) return [];
  const records: BackupRecord[] = [];
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith('.json')) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')) as BackupRecord;
      if (parsed && typeof parsed.id === 'string' && typeof parsed.createdAt === 'number') {
        records.push(parsed);
      }
    } catch {
      // ignore corrupted backup file
    }
  }
  return records.sort((a, b) => b.createdAt - a.createdAt);
}

function saveBackupSnapshot(
  dataDir: string,
  harnessId: string,
  opts: {
    configPath: string;
    existedBefore: boolean;
    beforeContent: string | null;
    changedKeys: string[];
    summary: string;
  },
): BackupRecord {
  const dir = getBackupDir(dataDir, harnessId);
  fs.mkdirSync(dir, { recursive: true });
  const existing = listBackupRecords(dataDir, harnessId);
  const isInitialBaseline = !existing.some((b) => b.isInitialBaseline);
  const createdAt = Date.now();
  const id = `snap-${createdAt}-${randomUUID().slice(0, 8)}`;
  const record: BackupRecord = {
    id,
    createdAt,
    summary: opts.summary,
    configPath: opts.configPath,
    existedBefore: opts.existedBefore,
    isInitialBaseline,
    changedKeys: opts.changedKeys,
    sizeBytes: opts.beforeContent ? Buffer.byteLength(opts.beforeContent, 'utf8') : 0,
    beforeContent: opts.beforeContent,
  };
  writeFileAtomic(path.join(dir, `${id}.json`), JSON.stringify(record, null, 2));

  // Keep up to 20 non-baseline snapshots plus the permanent initial baseline
  const nonBaseline = [record, ...existing].filter((r) => !r.isInitialBaseline);
  if (nonBaseline.length > 20) {
    for (const stale of nonBaseline.slice(20)) {
      try {
        fs.unlinkSync(path.join(dir, `${stale.id}.json`));
      } catch {
        // ignore
      }
    }
  }
  return record;
}

// ── Core Inspect / Update / Rollback Operations ───────────────────────────────

function readProfileCurrentState(
  profile: HarnessNativeProfile,
  configPath: string | null,
  activeModelHint: string | null,
): {
  exists: boolean;
  rawContent: string;
  values: Record<string, ScalarConfigValue>;
  extraModelSpecs: Map<string, { contextWindow?: number; maxOutputTokens?: number }>;
  previewLines: string[];
} {
  const exists = Boolean(configPath && fs.existsSync(configPath));
  const rawContent = exists && configPath ? fs.readFileSync(configPath, 'utf8') : '';
  const values: Record<string, ScalarConfigValue> = {};
  const previewLines: string[] = [];

  let parsedJson: Record<string, unknown> | undefined;
  if ((profile.format === 'json' || profile.format === 'jsonc') && rawContent.trim()) {
    try {
      parsedJson = parseJsonObject(rawContent);
    } catch {
      parsedJson = {};
    }
  }

  // First pass: resolve active model for section-dynamic TOML keys (e.g. Kimi [models."<model>"])
  let resolvedActiveModel = activeModelHint;
  for (const b of profile.fields) {
    if (b.field.key !== 'model') continue;
    let raw: unknown;
    if (profile.format === 'json' || profile.format === 'jsonc') {
      raw = b.jsonFlatKey ? parsedJson?.[b.jsonFlatKey] : b.jsonPath ? getJsonPath(parsedJson ?? {}, b.jsonPath) : undefined;
    } else if (profile.format === 'toml' && b.tomlKey) {
      const sec = typeof b.tomlSection === 'function' ? b.tomlSection(resolvedActiveModel) : (b.tomlSection ?? null);
      raw = readTomlScalar(rawContent, sec, b.tomlKey);
    } else if (profile.format === 'yaml' && b.yamlKey) {
      raw = readYamlScalar(rawContent, b.yamlKey);
    }
    const val = b.fromNative ? b.fromNative(raw) : (raw as ScalarConfigValue ?? null);
    if (typeof val === 'string' && val.trim()) {
      resolvedActiveModel = val.trim();
    }
  }

  for (const b of profile.fields) {
    let raw: unknown;
    if (profile.format === 'json' || profile.format === 'jsonc') {
      raw = b.jsonFlatKey ? parsedJson?.[b.jsonFlatKey] : b.jsonPath ? getJsonPath(parsedJson ?? {}, b.jsonPath) : undefined;
    } else if (profile.format === 'toml' && b.tomlKey) {
      const sec = typeof b.tomlSection === 'function' ? b.tomlSection(resolvedActiveModel) : (b.tomlSection ?? null);
      raw = readTomlScalar(rawContent, sec, b.tomlKey);
    } else if (profile.format === 'yaml' && b.yamlKey) {
      raw = readYamlScalar(rawContent, b.yamlKey);
    }
    const scalar = b.fromNative ? b.fromNative(raw) : ((raw ?? null) as ScalarConfigValue);
    values[b.field.key] = scalar ?? null;
    if (scalar !== null && scalar !== undefined && scalar !== '') {
      previewLines.push(`${b.field.nativeKey} = ${JSON.stringify(scalar)}`);
    }
  }

  const extraModelSpecs =
    profile.readExtraModelSpecs?.(configPath, parsedJson) ??
    new Map<string, { contextWindow?: number; maxOutputTokens?: number }>();

  return { exists, rawContent, values, extraModelSpecs, previewLines };
}

export function getNativeContextSpecsForHarness(opts: {
  driverId: string;
  pluginSettings?: Readonly<Record<string, unknown>>;
  activeModelId?: string | null;
}): {
  nativeGlobalContextWindow: number | null;
  nativeGlobalMaxOutputTokens: number | null;
  perModelNativeSpecs: Map<string, { contextWindow?: number; maxOutputTokens?: number }>;
} {
  const profile = NATIVE_CONFIG_PROFILES[opts.driverId.trim().toLowerCase()];
  if (!profile) {
    return {
      nativeGlobalContextWindow: null,
      nativeGlobalMaxOutputTokens: null,
      perModelNativeSpecs: new Map(),
    };
  }
  const configPath = profile.resolveConfigPath(opts.pluginSettings);
  const state = readProfileCurrentState(profile, configPath, opts.activeModelId ?? null);
  const ctxVal = state.values.contextWindow;
  const outVal = state.values.maxOutputTokens;
  return {
    nativeGlobalContextWindow: typeof ctxVal === 'number' && ctxVal >= 4096 ? ctxVal : null,
    nativeGlobalMaxOutputTokens: typeof outVal === 'number' && outVal >= 256 ? outVal : null,
    perModelNativeSpecs: state.extraModelSpecs,
  };
}

export function inspectHarnessNativeConfig(opts: {
  harness: HarnessInfo;
  dataDir: string;
  pluginSettings?: Readonly<Record<string, unknown>>;
}): HarnessNativeConfigInspection {
  const driverId = (opts.harness.driverId ?? opts.harness.kind).trim().toLowerCase();
  const profile = NATIVE_CONFIG_PROFILES[driverId] ?? {
    driverId,
    format: 'readonly' as const,
    readonlyReason: '该自定义引擎未注册内置底层配置文件映射，请在引擎自身配置文件中修改参数。',
    resolveConfigPath: () => null,
    fields: [],
  };

  const configPath = profile.resolveConfigPath(opts.pluginSettings);
  const activeHint = opts.harness.defaultModelId ?? opts.harness.models[0]?.id ?? null;
  const state = readProfileCurrentState(profile, configPath, activeHint);

  const activeModelId =
    (typeof state.values.model === 'string' && state.values.model.trim() ? state.values.model.trim() : null) ??
    activeHint;

  const nativeGlobalContextWindow =
    typeof state.values.contextWindow === 'number' && state.values.contextWindow >= 4096
      ? state.values.contextWindow
      : null;
  const nativeGlobalMaxOutputTokens =
    typeof state.values.maxOutputTokens === 'number' && state.values.maxOutputTokens >= 256
      ? state.values.maxOutputTokens
      : null;

  const enrichedModels: HarnessModelInfo[] = enrichHarnessModelsWithContext(opts.harness.models, {
    driverId,
    nativeGlobalContextWindow,
    nativeGlobalMaxOutputTokens,
    perModelNativeSpecs: state.extraModelSpecs,
  });

  const activeModelObj = enrichedModels.find((m) => m.id === activeModelId);
  const perModelSpec = activeModelId ? state.extraModelSpecs.get(activeModelId) : undefined;
  const catalogSpec = inferCatalogModelContextSpec(activeModelId, driverId);
  const resolvedContext = resolveModelContextSpec({
    modelId: activeModelId,
    driverId,
    liveContextWindow: activeModelObj?.contextWindowSource === 'live_probe' ? activeModelObj.contextWindow : undefined,
    nativeContextWindow: perModelSpec?.contextWindow,
    userOverrideContextWindow: nativeGlobalContextWindow,
  });

  const effectiveContextWindow = resolvedContext.contextWindow;
  const defaultContextWindow = perModelSpec?.contextWindow ?? resolvedContext.defaultContextWindow ?? catalogSpec.contextWindow;
  const defaultContextWindowSource = perModelSpec?.contextWindow
    ? 'native_config'
    : activeModelObj?.contextWindowSource === 'live_probe'
      ? 'live_probe'
      : 'catalog_default';

  let effectiveCompactThresholdPct: number | null = profile.defaultCompactPct ?? 80;
  let effectiveCompactTokenLimit: number | null = null;

  if (state.values.disableAutoCompaction === true || state.values.autoCompact === false) {
    effectiveCompactThresholdPct = 0;
    effectiveCompactTokenLimit = null;
  } else if (typeof state.values.autoCompactPct === 'number') {
    effectiveCompactThresholdPct = state.values.autoCompactPct;
    effectiveCompactTokenLimit =
      state.values.autoCompactPct > 0
        ? Math.round((effectiveContextWindow * state.values.autoCompactPct) / 100)
        : null;
  } else if (typeof state.values.autoCompactTokenLimit === 'number' && state.values.autoCompactTokenLimit > 0) {
    effectiveCompactTokenLimit = state.values.autoCompactTokenLimit;
    effectiveCompactThresholdPct = Math.min(
      99,
      Math.max(1, Math.round((state.values.autoCompactTokenLimit / effectiveContextWindow) * 100)),
    );
  } else if (typeof state.values.reservedContextSize === 'number' && state.values.reservedContextSize > 0) {
    const trigger = Math.max(4096, effectiveContextWindow - state.values.reservedContextSize);
    effectiveCompactTokenLimit = trigger;
    effectiveCompactThresholdPct = Math.min(99, Math.max(1, Math.round((trigger / effectiveContextWindow) * 100)));
  } else if (effectiveCompactThresholdPct !== null) {
    effectiveCompactTokenLimit = Math.round((effectiveContextWindow * effectiveCompactThresholdPct) / 100);
  }

  const fields: HarnessNativeConfigField[] = profile.fields.map((b) => ({
    ...b.field,
    currentValue: state.values[b.field.key] ?? null,
  }));

  const backups: HarnessNativeConfigBackupMeta[] = listBackupRecords(opts.dataDir, opts.harness.id).map(
    ({ beforeContent: _raw, configPath: _cp, ...meta }) => meta,
  );

  return {
    harnessId: opts.harness.id,
    driverId,
    displayName: opts.harness.displayName,
    configPath,
    format: profile.format,
    exists: state.exists,
    writable: profile.format !== 'readonly' && Boolean(configPath),
    ...(profile.readonlyReason ? { readonlyReason: profile.readonlyReason } : {}),
    activeModelId,
    defaultContextWindow,
    defaultContextWindowSource,
    effectiveContextWindow,
    effectiveCompactThresholdPct,
    effectiveCompactTokenLimit,
    fields,
    values: state.values,
    detectedModels: enrichedModels,
    backups,
    previewSnippet: state.previewLines.length > 0 ? state.previewLines.join('\n') : undefined,
  };
}

export function applyHarnessNativeConfigUpdate(opts: {
  harness: HarnessInfo;
  dataDir: string;
  pluginSettings?: Readonly<Record<string, unknown>>;
  values: Record<string, ScalarConfigValue>;
  summary?: string;
}): {
  inspection: HarnessNativeConfigInspection;
  appliedKeys: string[];
  backupId: string | null;
} {
  const driverId = (opts.harness.driverId ?? opts.harness.kind).trim().toLowerCase();
  const profile = NATIVE_CONFIG_PROFILES[driverId];
  if (!profile || profile.format === 'readonly') {
    throw new Error(profile?.readonlyReason || `引擎 ${opts.harness.displayName} 不支持直接修改底层配置文件`);
  }
  const configPath = profile.resolveConfigPath(opts.pluginSettings);
  if (!configPath) {
    throw new Error(`无法解析引擎 ${opts.harness.displayName} 的底层配置文件路径`);
  }

  const bindingsByKey = new Map(profile.fields.map((b) => [b.field.key, b]));
  for (const key of Object.keys(opts.values)) {
    if (!bindingsByKey.has(key)) {
      throw new Error(`该引擎不支持写入配置项: ${key}`);
    }
  }

  const activeHint =
    (typeof opts.values.model === 'string' && opts.values.model.trim() ? opts.values.model.trim() : null) ??
    opts.harness.defaultModelId ??
    opts.harness.models[0]?.id ??
    null;

  const beforeState = readProfileCurrentState(profile, configPath, activeHint);
  const changedKeys: string[] = [];

  for (const [key, rawNext] of Object.entries(opts.values)) {
    const binding = bindingsByKey.get(key)!;
    const prev = beforeState.values[key] ?? null;
    const normalizedNext = rawNext === '' ? null : rawNext;
    if (normalizedNext !== null && binding.field.kind === 'number') {
      if (typeof normalizedNext !== 'number' || !Number.isFinite(normalizedNext)) {
        throw new Error(`配置项「${binding.field.label}」必须是有效数字`);
      }
      if (binding.field.min !== undefined && normalizedNext < binding.field.min) {
        throw new Error(`配置项「${binding.field.label}」不能小于 ${binding.field.min}`);
      }
      if (binding.field.max !== undefined && normalizedNext > binding.field.max) {
        throw new Error(`配置项「${binding.field.label}」不能大于 ${binding.field.max}`);
      }
    }
    if (prev !== normalizedNext) {
      changedKeys.push(key);
    }
  }

  if (changedKeys.length === 0) {
    return {
      inspection: inspectHarnessNativeConfig({
        harness: opts.harness,
        dataDir: opts.dataDir,
        pluginSettings: opts.pluginSettings,
      }),
      appliedKeys: [],
      backupId: null,
    };
  }

  // Always snapshot before mutating native config file
  const backup = saveBackupSnapshot(opts.dataDir, opts.harness.id, {
    configPath,
    existedBefore: beforeState.exists,
    beforeContent: beforeState.exists ? beforeState.rawContent : null,
    changedKeys,
    summary: opts.summary?.trim() || `修改 ${changedKeys.join(', ')}`,
  });

  if (profile.format === 'json' || profile.format === 'jsonc') {
    const obj = beforeState.rawContent.trim() ? parseJsonObject(beforeState.rawContent) : {};
    for (const key of changedKeys) {
      const binding = bindingsByKey.get(key)!;
      const val = opts.values[key] === '' ? null : opts.values[key]!;
      const nativeVal = binding.toNative ? binding.toNative(val) : val === null ? undefined : val;
      if (binding.jsonFlatKey) {
        if (nativeVal === undefined) delete obj[binding.jsonFlatKey];
        else obj[binding.jsonFlatKey] = nativeVal;
      } else if (binding.jsonPath) {
        if (nativeVal === undefined) deleteJsonPath(obj, binding.jsonPath);
        else setJsonPath(obj, binding.jsonPath, nativeVal);
      }
    }
    writeFileAtomic(configPath, `${JSON.stringify(obj, null, 2)}\n`);
  } else if (profile.format === 'toml') {
    const targetModel =
      (typeof opts.values.model === 'string' && opts.values.model.trim() ? opts.values.model.trim() : null) ??
      (typeof beforeState.values.model === 'string' && beforeState.values.model.trim()
        ? beforeState.values.model.trim()
        : null) ??
      activeHint;
    const tomlPatches: Array<{ section: string | null; key: string; value: unknown }> = [];
    for (const key of changedKeys) {
      const binding = bindingsByKey.get(key)!;
      if (!binding.tomlKey) continue;
      const val = opts.values[key] === '' ? null : opts.values[key]!;
      const nativeVal = binding.toNative ? binding.toNative(val) : val === null ? undefined : val;
      const section =
        typeof binding.tomlSection === 'function'
          ? binding.tomlSection(targetModel)
          : (binding.tomlSection ?? null);
      tomlPatches.push({ section, key: binding.tomlKey, value: nativeVal });
    }
    const nextContent = patchTomlScalars(beforeState.rawContent, tomlPatches);
    writeFileAtomic(configPath, nextContent);
  } else if (profile.format === 'yaml') {
    const yamlPatches: Array<{ key: string; value: unknown }> = [];
    for (const key of changedKeys) {
      const binding = bindingsByKey.get(key)!;
      if (!binding.yamlKey) continue;
      const val = opts.values[key] === '' ? null : opts.values[key]!;
      const nativeVal = binding.toNative ? binding.toNative(val) : val === null ? undefined : val;
      yamlPatches.push({ key: binding.yamlKey, value: nativeVal });
    }
    const nextContent = patchYamlScalars(beforeState.rawContent, yamlPatches);
    writeFileAtomic(configPath, nextContent);
  }

  return {
    inspection: inspectHarnessNativeConfig({
      harness: opts.harness,
      dataDir: opts.dataDir,
      pluginSettings: opts.pluginSettings,
    }),
    appliedKeys: changedKeys,
    backupId: backup.id,
  };
}

export function rollbackHarnessNativeConfig(opts: {
  harness: HarnessInfo;
  dataDir: string;
  pluginSettings?: Readonly<Record<string, unknown>>;
  backupId?: string;
}): {
  inspection: HarnessNativeConfigInspection;
  restoredBackupId: string;
} {
  const records = listBackupRecords(opts.dataDir, opts.harness.id);
  if (records.length === 0) {
    throw new Error('没有可回退的配置文件快照');
  }
  const target = opts.backupId
    ? records.find((r) => r.id === opts.backupId)
    : records[0];
  if (!target) {
    throw new Error(`未找到指定的配置快照: ${opts.backupId}`);
  }

  const driverId = (opts.harness.driverId ?? opts.harness.kind).trim().toLowerCase();
  const profile = NATIVE_CONFIG_PROFILES[driverId];
  const expectedPath = profile?.resolveConfigPath(opts.pluginSettings);
  const restorePath = expectedPath || target.configPath;
  if (!restorePath) {
    throw new Error('无法确定需要恢复的底层配置文件路径');
  }

  // Restore exact raw file bytes (or remove file if HarnessMate created it fresh)
  if (!target.existedBefore || target.beforeContent === null) {
    if (fs.existsSync(restorePath)) {
      fs.unlinkSync(restorePath);
    }
  } else {
    writeFileAtomic(restorePath, target.beforeContent);
  }

  return {
    inspection: inspectHarnessNativeConfig({
      harness: opts.harness,
      dataDir: opts.dataDir,
      pluginSettings: opts.pluginSettings,
    }),
    restoredBackupId: target.id,
  };
}
