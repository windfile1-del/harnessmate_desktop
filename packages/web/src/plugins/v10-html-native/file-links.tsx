import { createContext, useContext, type ReactNode } from 'react';
import { Icon } from './blue-ui';

export type PreviewKind = 'html' | 'video' | 'audio' | 'image' | 'pdf' | 'text' | 'binary';

export interface ParsedFileLink {
  path: string;
  line?: number;
  endLine?: number;
  isFileUrl: boolean;
  isDirectory: boolean;
  previewKind: PreviewKind;
}

export interface FileLinkHandlers {
  openPreview: (targetPath: string, line?: number, endLine?: number) => void;
  revealInFolder: (targetPath: string) => void;
}

export const FileLinkContext = createContext<FileLinkHandlers | null>(null);

const HTML_EXTS = new Set(['html', 'htm', 'svg']);
const VIDEO_EXTS = new Set(['mp4', 'm4v', 'webm', 'mov']);
const AUDIO_EXTS = new Set(['mp3', 'wav', 'ogg', 'm4a', 'flac', 'aac']);
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'avif']);
const TEXT_EXTS = new Set([
  'txt', 'md', 'markdown', 'mdx', 'json', 'jsonl', 'yaml', 'yml', 'xml', 'csv', 'tsv',
  'log', 'ini', 'toml', 'conf', 'cfg', 'env', 'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs',
  'py', 'rs', 'go', 'java', 'kt', 'cs', 'c', 'cpp', 'cc', 'h', 'hpp', 'css', 'scss',
  'less', 'sql', 'sh', 'bash', 'zsh', 'ps1', 'psm1', 'bat', 'cmd', 'vue', 'svelte',
  'php', 'rb', 'swift', 'lua', 'r', 'diff', 'patch', 'gitignore', 'editorconfig',
]);
const BINARY_KNOWN_EXTS = new Set([
  'exe', 'dll', 'msi', 'zip', '7z', 'rar', 'tar', 'gz', 'bz2', 'xz', 'iso', 'bin',
  'dmg', 'pkg', 'deb', 'rpm', 'apk', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx',
  'odt', 'ods', 'odp', 'sqlite', 'db', 'wasm', 'ttf', 'otf', 'woff', 'woff2', 'lnk',
]);
const TEXT_BASENAMES = new Set(['readme', 'license', 'makefile', 'dockerfile', 'agents.md', 'gemini.md']);
const CODE_GLOBAL_PREFIX_RE = /^(?:console|math|window|document|object|array|promise|process|fs|path|json|number|string|error|date|url|node)\.[a-z]+$/i;
const DOMAIN_LIKE_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|dev|cn|app|gov|edu|ai|co|me|xyz|info)(?:[/:]|$)/i;

function basenameOf(raw: string): string {
  return raw.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) ?? raw;
}

function extOf(raw: string): string {
  const base = basenameOf(raw);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

export function classifyPreviewKind(rawPath: string): PreviewKind {
  const cleaned = rawPath.replace(/#L\d+(?:-L?\d+)?$/i, '').replace(/[\\/]+$/, '');
  const base = basenameOf(cleaned).toLowerCase();
  const ext = extOf(cleaned);
  if (HTML_EXTS.has(ext)) return 'html';
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (ext === 'pdf') return 'pdf';
  if (TEXT_EXTS.has(ext) || TEXT_BASENAMES.has(base)) return 'text';
  return 'binary';
}

export function isPreviewableFilePath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed || /[\\/]$/.test(trimmed)) return false;
  return classifyPreviewKind(trimmed) !== 'binary';
}

function stripTrailingPunctuation(raw: string): string {
  let out = raw;
  while (out.length > 1 && /[),.;:!?\]}>，。；：、！？）】》"'`]$/.test(out)) {
    const ch = out.at(-1)!;
    if (ch === ')' && out.includes('(')) break;
    out = out.slice(0, -1);
  }
  return out;
}

export function parseFileLinkTarget(
  raw: string,
  opts?: { allowBareFilename?: boolean },
): ParsedFileLink | null {
  let value = raw.trim();
  if (!value || value.length > 4096 || /[\x00-\x1f<>|?*]/.test(value)) return null;

  let isFileUrl = false;
  let line: number | undefined;
  let endLine: number | undefined;

  if (/^file:\/\//i.test(value)) {
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== 'file:' || (parsed.host && parsed.host.toLowerCase() !== 'localhost')) {
        return null;
      }
      const hashMatch = /^#L(\d+)(?:-L?(\d+))?$/i.exec(parsed.hash);
      if (hashMatch) {
        line = Number(hashMatch[1]);
        if (hashMatch[2]) endLine = Number(hashMatch[2]);
      }
      value = decodeURIComponent(parsed.pathname);
      if (/^\/[a-z]:[\\/]/i.test(value)) value = value.slice(1);
      isFileUrl = true;
    } catch {
      return null;
    }
  } else {
    if (/^(?:https?|mailto|javascript|vbscript|data|tel|wss?|chrome|about|conversation|harnessmate):/i.test(value)) {
      return null;
    }
    if (value.startsWith('#') || /^[/\\]{2}/.test(value) || value.includes('"')) return null;

    const hashMatch = /#L(\d+)(?:-L?(\d+))?$/i.exec(value);
    if (hashMatch) {
      line = Number(hashMatch[1]);
      if (hashMatch[2]) endLine = Number(hashMatch[2]);
      value = value.slice(0, hashMatch.index);
    } else {
      const colonMatch = /^(.+\.[a-z0-9]{1,12}):(\d+)(?::\d+)?$/i.exec(value);
      if (colonMatch) {
        value = colonMatch[1]!;
        line = Number(colonMatch[2]);
      }
    }
    if (/^\/[a-z]:[\\/]/i.test(value)) value = value.slice(1);
  }

  const isWinAbs = /^[a-z]:[\\/]/i.test(value);
  const hasSlash = value.includes('/') || value.includes('\\');
  const isDirectory = /[\\/]$/.test(value);
  const ext = extOf(value);
  const base = basenameOf(value).toLowerCase();
  const isKnownExt = TEXT_EXTS.has(ext) || HTML_EXTS.has(ext) || VIDEO_EXTS.has(ext) ||
    AUDIO_EXTS.has(ext) || IMAGE_EXTS.has(ext) || ext === 'pdf' || BINARY_KNOWN_EXTS.has(ext) ||
    TEXT_BASENAMES.has(base);

  if (!isFileUrl && !isWinAbs) {
    if (hasSlash) {
      if (/\s/.test(value)) return null;
      if (DOMAIN_LIKE_RE.test(value)) return null;
      if (!isKnownExt && !isDirectory && !value.startsWith('./') && !value.startsWith('../')) return null;
      // Avoid matching obvious ratios or CLI flags like "a/b" or "/compact"
      if (/^\/[a-z0-9_-]+$/i.test(value)) return null;
      if (!isKnownExt && !isDirectory && value.split(/[\\/]/).filter(Boolean).length < 2) return null;
    } else if (opts?.allowBareFilename) {
      if (/\s/.test(value) || value.startsWith('-') || value.startsWith('.')) return null;
      if (CODE_GLOBAL_PREFIX_RE.test(value)) return null;
      if (!isKnownExt) return null;
    } else {
      return null;
    }
  }

  if (!value.replace(/[\\/]/g, '')) return null;

  return {
    path: value,
    ...(line && Number.isSafeInteger(line) && line > 0 ? { line } : {}),
    ...(endLine && Number.isSafeInteger(endLine) && endLine > 0 ? { endLine } : {}),
    isFileUrl,
    isDirectory,
    previewKind: isDirectory ? 'binary' : classifyPreviewKind(value),
  };
}

const PLAIN_TEXT_FILE_RE = /(?:file:\/\/\/[^\s<>"'|?*\x00-\x1f]+|(?<![\w:/\\])(?:\/)?[a-zA-Z]:[\\/][^\s<>"'|?*\x00-\x1f，。；：、（）【】]+|(?<![\w:/\\])(?:\.\.?[\\/])?(?:[a-zA-Z0-9_.-]+[\\/])+[a-zA-Z0-9_.-]+(?:#L\d+(?:-L?\d+)?)?)/g;

export function linkifyTextNode(text: string): ReactNode {
  if (!text || (!text.includes('/') && !text.includes('\\') && !text.includes('file://'))) {
    return text;
  }
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  PLAIN_TEXT_FILE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PLAIN_TEXT_FILE_RE.exec(text)) !== null) {
    const raw = match[0];
    const clean = stripTrailingPunctuation(raw);
    const parsed = parseFileLinkTarget(clean, { allowBareFilename: false });
    if (!parsed) continue;
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    nodes.push(
      <FileLinkChip key={`${match.index}:${clean}`} target={parsed}>
        {clean}
      </FileLinkChip>,
    );
    const consumedEnd = match.index + clean.length;
    lastIndex = consumedEnd;
    if (clean.length < raw.length) {
      PLAIN_TEXT_FILE_RE.lastIndex = consumedEnd;
    }
  }
  if (!nodes.length) return text;
  if (lastIndex < text.length) nodes.push(text.slice(lastIndex));
  return nodes;
}

export function linkifyReactChildren(children: ReactNode): ReactNode {
  if (typeof children === 'string') return linkifyTextNode(children);
  if (Array.isArray(children)) {
    return children.map((child, idx) =>
      typeof child === 'string' ? <span key={idx}>{linkifyTextNode(child)}</span> : child,
    );
  }
  return children;
}

export function FileLinkChip({
  target,
  children,
  inlineCode = false,
}: {
  target: ParsedFileLink;
  children: ReactNode;
  inlineCode?: boolean;
}) {
  const handlers = useContext(FileLinkContext);
  if (!handlers) {
    return inlineCode ? <code>{children}</code> : <span>{children}</span>;
  }
  const canPreview = target.previewKind !== 'binary' && !target.isDirectory;
  const lineSuffix = target.line ? (target.endLine ? `#L${target.line}-L${target.endLine}` : `#L${target.line}`) : '';
  const displayPath = target.path + lineSuffix;
  return (
    <span className="hm-file-link-group">
      <button
        type="button"
        className={inlineCode ? 'hm-file-link is-code' : 'hm-file-link'}
        title={canPreview ? `侧栏预览：${displayPath}` : `在文件管理器中定位：${displayPath}`}
        onClick={(e) => {
          e.stopPropagation();
          if (canPreview) handlers.openPreview(target.path, target.line, target.endLine);
          else handlers.revealInFolder(target.path);
        }}
      >
        <Icon name={target.isDirectory ? 'folder' : canPreview ? 'paper' : 'folder'} size={12} />
        {inlineCode ? <code>{children}</code> : <span>{children}</span>}
      </button>
      {canPreview && (
        <button
          type="button"
          className="hm-file-reveal"
          title={`在文件管理器中定位：${target.path}`}
          aria-label={`在文件管理器中定位 ${target.path}`}
          onClick={(e) => {
            e.stopPropagation();
            handlers.revealInFolder(target.path);
          }}
        >
          <Icon name="folder" size={11} />
        </button>
      )}
    </span>
  );
}
