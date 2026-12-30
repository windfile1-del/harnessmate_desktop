import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { captureWorkspaceSnapshot, sanitizeSnapshotResult } from './snapshot.mjs';

const IS_WIN = process.platform === 'win32';

const DEFAULT_MAX_READ_BYTES = 256 * 1024;
const DEFAULT_MAX_EDIT_BYTES = 1024 * 1024;
const DEFAULT_MAX_LIST_ENTRIES = 500;
const DEFAULT_MAX_DIFF_BYTES = 16 * 1024;
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_COMMAND_LENGTH = 32 * 1024;

const SENSITIVE_DIR_NAMES = new Set([
  '.git',
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.azure',
  '.gcloud',
  '.vault',
]);

const SENSITIVE_FILE_NAMES = new Set([
  '.git',
  '.git-credentials',
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.pypirc',
  '.netrc',
  '_netrc',
  '.pgpass',
  '.my.cnf',
  '.htpasswd',
  '.dockercfg',
  '.vault-token',
  '.token',
  '.api_key',
  '.apikey',
  '.secrets',
  'auth.json',
  'credentials',
  'credentials.json',
  'secrets.json',
  'secrets.yaml',
  'secrets.yml',
  'secret.json',
  'master.key',
  'service-account.json',
  'service_account.json',
  'kubeconfig',
  'token.json',
  'tokens.json',
  'cookies.txt',
]);

const SAFE_ENV_TEMPLATE_RE = /^\.env\.(example|sample|template)$/i;
const ENV_FILE_RE = /^\.env(\..+)?$/i;
const PRIVATE_KEY_NAME_RE = /^id_(rsa|dsa|ecdsa|ed25519|xmss)$/i;
const SENSITIVE_EXT_RE = /\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk|ovpn)$/i;

const ENV_WHITELIST_WIN = [
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'COMSPEC',
  'WINDIR',
  'OS',
  'SYSTEMDRIVE',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TZ',
  'NO_COLOR',
  'FORCE_COLOR',
  'CI',
];

const ENV_WHITELIST_POSIX = [
  'PATH',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TMPDIR',
  'TEMP',
  'TMP',
  'TZ',
  'NO_COLOR',
  'FORCE_COLOR',
  'CI',
];

const READ_ONLY_TOOL_DEFS = Object.freeze([
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List files and directories inside a workspace directory.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Relative path to a directory within the workspace (defaults to ".").',
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a UTF-8 text file within the workspace.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Relative path to the file within the workspace.',
          },
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
  },
]);

const WRITE_TOOL_DEFS = Object.freeze([
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: 'Create a new file (with empty oldText) or apply a unique exact-text replacement to an existing file in the workspace.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Relative path to the file within the workspace.',
          },
          oldText: {
            type: 'string',
            description: 'Exact text to replace (must match uniquely). Pass an empty string "" to create a new file.',
          },
          newText: {
            type: 'string',
            description: 'Replacement text or full content for a newly created file.',
          },
        },
        required: ['path', 'oldText', 'newText'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description: 'Run a shell command in the workspace directory.',
      parameters: {
        type: 'object',
        properties: {
          command: {
            type: 'string',
            description: 'The shell command to execute.',
          },
        },
        required: ['command'],
        additionalProperties: false,
      },
    },
  },
]);

function cloneToolDef(def) {
  return structuredClone(def);
}

/**
 * Returns OpenAI-compatible tool definitions for the requested permission mode.
 * Only 'manual' exposes write/exec tools; 'plan' and any non-'manual' mode are read-only.
 */
export function toolsFor(mode) {
  const defs = mode === 'manual'
    ? [...READ_ONLY_TOOL_DEFS, ...WRITE_TOOL_DEFS]
    : READ_ONLY_TOOL_DEFS;
  return defs.map(cloneToolDef);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeForCompare(targetPath) {
  const resolved = path.resolve(targetPath);
  return IS_WIN ? resolved.toLowerCase() : resolved;
}

function isInsideRoot(rootReal, candidatePath) {
  const rootCmp = normalizeForCompare(rootReal);
  const candCmp = normalizeForCompare(candidatePath);
  if (candCmp === rootCmp) return true;
  const rel = path.relative(rootCmp, candCmp);
  if (rel === '' || rel === '.') return true;
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return false;
  }
  const prefix = rootCmp.endsWith(path.sep) ? rootCmp : `${rootCmp}${path.sep}`;
  return candCmp.startsWith(prefix);
}

function toPosixRelative(rootReal, targetPath) {
  const rel = path.relative(rootReal, targetPath);
  if (!rel || rel === '.') return '.';
  return rel.split(path.sep).join('/');
}

function cleanSegmentForPolicy(segment) {
  // Windows ignores trailing dots/spaces in filenames; strip them when checking policies.
  const stripped = IS_WIN ? segment.replace(/[. ]+$/, '') : segment;
  return stripped.toLowerCase();
}

function checkSensitiveRelativePath(relPosix) {
  if (!relPosix || relPosix === '.') return null;
  const segments = relPosix.split('/').filter(Boolean);
  for (let i = 0; i < segments.length; i += 1) {
    const raw = segments[i];
    const norm = cleanSegmentForPolicy(raw);
    const isLast = i === segments.length - 1;

    if (norm === '.git') {
      return 'Access to .git is not allowed';
    }
    if (SENSITIVE_DIR_NAMES.has(norm)) {
      return `Access to sensitive path "${raw}" is not allowed`;
    }
    if (norm === '.config' && i + 1 < segments.length) {
      const next = cleanSegmentForPolicy(segments[i + 1]);
      if (next === 'gcloud' || next === 'gh' || next === 'helm') {
        return `Access to sensitive path ".config/${segments[i + 1]}" is not allowed`;
      }
    }
    if (isLast) {
      if (SENSITIVE_FILE_NAMES.has(norm)) {
        return `Access to sensitive file "${raw}" is not allowed`;
      }
      if (ENV_FILE_RE.test(norm) && !SAFE_ENV_TEMPLATE_RE.test(norm)) {
        return `Access to environment file "${raw}" is not allowed`;
      }
      if (PRIVATE_KEY_NAME_RE.test(norm) || SENSITIVE_EXT_RE.test(norm)) {
        return `Access to credential or private key file "${raw}" is not allowed`;
      }
    }
  }
  return null;
}

function validateRawInputPath(rawPath) {
  if (typeof rawPath !== 'string') {
    throw new Error('Path must be a string');
  }
  if (rawPath.includes('\0')) {
    throw new Error('Path contains invalid NUL byte');
  }
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new Error('Path must not be empty');
  }
  // Reject Windows device/extended-length/UNC paths.
  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
    throw new Error('UNC and device paths are not allowed');
  }
  if (IS_WIN) {
    // Allow a single leading drive letter like D:\... only when checking containment,
    // but forbid any other colon (NTFS Alternate Data Streams like file.txt:stream).
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx !== -1) {
      const validDrivePrefix = colonIdx === 1 && /^[a-zA-Z]$/.test(trimmed[0]);
      if (!validDrivePrefix || trimmed.indexOf(':', colonIdx + 1) !== -1) {
        throw new Error('Invalid colon or alternate data stream in path');
      }
    }
  }
  return trimmed;
}

async function resolveWorkspaceRoot(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) {
    throw new Error('Invalid working directory');
  }
  let rootReal;
  try {
    rootReal = await fs.realpath(cwd);
  } catch {
    throw new Error('Working directory does not exist');
  }
  const st = await fs.stat(rootReal);
  if (!st.isDirectory()) {
    throw new Error('Working directory is not a directory');
  }
  return rootReal;
}

/**
 * Resolves a path inside workspace root, verifying:
 * - No escaping outside rootReal (both lexically and after symlink resolution)
 * - No .git or sensitive file access (both before and after symlink resolution)
 * - Safe handling of non-existent paths (walks to deepest existing ancestor and checks realpath)
 * - Optional disallowSymlinkTarget (for edit_file so dangling or existing symlinks are never overwritten)
 */
async function resolveWorkspacePath(rootReal, rawPath, { allowMissing = false, disallowSymlinkTarget = false } = {}) {
  const input = validateRawInputPath(rawPath);
  const candidate = path.resolve(rootReal, input);

  if (!isInsideRoot(rootReal, candidate)) {
    throw new Error(`Path escapes workspace: ${rawPath}`);
  }

  const lexicalRel = toPosixRelative(rootReal, candidate);
  const lexicalPolicyErr = checkSensitiveRelativePath(lexicalRel);
  if (lexicalPolicyErr) {
    throw new Error(lexicalPolicyErr);
  }

  // Check every existing ancestor and target for symlinks/junctions escaping root or targeting sensitive paths.
  const segments = lexicalRel === '.' ? [] : lexicalRel.split('/');
  let current = rootReal;
  let existingCount = 0;

  for (let i = 0; i < segments.length; i += 1) {
    const next = path.join(current, segments[i]);
    let lst;
    try {
      lst = await fs.lstat(next);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        break;
      }
      throw new Error(`Failed to inspect path: ${err?.message || 'unknown error'}`);
    }

    existingCount = i + 1;
    const isTarget = i === segments.length - 1;

    if (lst.isSymbolicLink()) {
      if (isTarget && disallowSymlinkTarget) {
        throw new Error(`Refusing to modify symbolic link: ${lexicalRel}`);
      }
      let resolvedLink;
      try {
        resolvedLink = await fs.realpath(next);
      } catch {
        throw new Error(`Broken or inaccessible symbolic link: ${lexicalRel}`);
      }
      if (!isInsideRoot(rootReal, resolvedLink)) {
        throw new Error(`Symbolic link escapes workspace: ${rawPath}`);
      }
      const linkRel = toPosixRelative(rootReal, resolvedLink);
      const linkPolicyErr = checkSensitiveRelativePath(linkRel);
      if (linkPolicyErr) {
        throw new Error(linkPolicyErr);
      }
    }

    current = next;
  }

  const targetExists = existingCount === segments.length;
  if (!targetExists) {
    if (!allowMissing) {
      throw new Error(`Path does not exist: ${lexicalRel}`);
    }
    // Verify deepest existing ancestor resolves inside rootReal and is a directory.
    const ancestorPath = existingCount === 0
      ? rootReal
      : path.join(rootReal, ...segments.slice(0, existingCount));
    const ancestorReal = await fs.realpath(ancestorPath);
    if (!isInsideRoot(rootReal, ancestorReal)) {
      throw new Error(`Parent path escapes workspace: ${rawPath}`);
    }
    const ancestorRel = toPosixRelative(rootReal, ancestorReal);
    const ancestorPolicyErr = checkSensitiveRelativePath(ancestorRel);
    if (ancestorPolicyErr) {
      throw new Error(ancestorPolicyErr);
    }
    const ancestorStat = await fs.stat(ancestorReal);
    if (!ancestorStat.isDirectory()) {
      throw new Error(`Parent path is not a directory: ${ancestorRel}`);
    }

    const remainingSegments = segments.slice(existingCount);
    const resolvedPath = path.join(ancestorReal, ...remainingSegments);
    if (!isInsideRoot(rootReal, resolvedPath)) {
      throw new Error(`Path escapes workspace: ${rawPath}`);
    }
    const resolvedRel = toPosixRelative(rootReal, resolvedPath);
    const resolvedPolicyErr = checkSensitiveRelativePath(resolvedRel);
    if (resolvedPolicyErr) {
      throw new Error(resolvedPolicyErr);
    }
    return {
      exists: false,
      resolvedPath,
      relPath: resolvedRel,
      lstat: null,
    };
  }

  const targetLstat = await fs.lstat(candidate);
  if (disallowSymlinkTarget && targetLstat.isSymbolicLink()) {
    throw new Error(`Refusing to modify symbolic link: ${lexicalRel}`);
  }

  let resolvedReal;
  try {
    resolvedReal = await fs.realpath(candidate);
  } catch {
    throw new Error(`Cannot resolve path: ${lexicalRel}`);
  }

  if (!isInsideRoot(rootReal, resolvedReal)) {
    throw new Error(`Resolved path escapes workspace: ${rawPath}`);
  }
  const resolvedRel = toPosixRelative(rootReal, resolvedReal);
  const resolvedPolicyErr = checkSensitiveRelativePath(resolvedRel);
  if (resolvedPolicyErr) {
    throw new Error(resolvedPolicyErr);
  }

  return {
    exists: true,
    resolvedPath: resolvedReal,
    relPath: resolvedRel,
    lstat: targetLstat,
  };
}

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function isLikelyBinary(buf) {
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

async function readBoundedFile(filePath, maxBytes) {
  const fh = await fs.open(filePath, 'r');
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      throw new Error('Target path is not a regular file');
    }
    const toRead = Math.min(st.size, maxBytes + 1);
    const buf = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const { bytesRead } = await fh.read(buf, offset, toRead - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const actual = buf.subarray(0, offset);
    const truncated = actual.length > maxBytes || st.size > maxBytes;
    const slice = truncated ? actual.subarray(0, maxBytes) : actual;
    return { buffer: slice, totalSize: st.size, truncated };
  } finally {
    await fh.close();
  }
}

async function awaitApprovalWithSignal(approve, payload, signal) {
  if (signal?.aborted) {
    return { cancelled: true, allowed: false };
  }

  let onAbort;
  const abortPromise = signal
    ? new Promise((resolve) => {
        onAbort = () => resolve({ cancelled: true, allowed: false });
        signal.addEventListener('abort', onAbort, { once: true });
      })
    : null;

  const approvePromise = Promise.resolve()
    .then(() => approve(payload))
    .then((decision) => ({ cancelled: Boolean(signal?.aborted), allowed: decision === true }));

  try {
    return abortPromise ? await Promise.race([approvePromise, abortPromise]) : await approvePromise;
  } finally {
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

function buildUnifiedDiff(relPath, beforeText, afterText, { isNew = false, maxBytes = DEFAULT_MAX_DIFF_BYTES } = {}) {
  const oldLines = isNew ? [] : splitLines(beforeText);
  const newLines = splitLines(afterText);

  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const headerOld = isNew ? '--- /dev/null' : `--- a/${relPath}`;
  const headerNew = `+++ b/${relPath}`;

  if (!isNew && prefix === oldLines.length && prefix === newLines.length) {
    return `${headerOld}\n${headerNew}\n(no changes)`;
  }

  const context = 3;
  const oldChangedEnd = oldLines.length - suffix;
  const newChangedEnd = newLines.length - suffix;

  const hunkOldStart = Math.max(0, prefix - context);
  const hunkNewStart = Math.max(0, prefix - context);
  const hunkOldEnd = Math.min(oldLines.length, oldChangedEnd + context);
  const hunkNewEnd = Math.min(newLines.length, newChangedEnd + context);

  const oldCount = hunkOldEnd - hunkOldStart;
  const newCount = hunkNewEnd - hunkNewStart;
  const oldStartNum = oldCount === 0 ? 0 : hunkOldStart + 1;
  const newStartNum = newCount === 0 ? 0 : hunkNewStart + 1;

  const lines = [
    headerOld,
    headerNew,
    `@@ -${oldStartNum},${oldCount} +${newStartNum},${newCount} @@`,
  ];

  for (let i = hunkOldStart; i < prefix; i += 1) {
    lines.push(` ${oldLines[i]}`);
  }
  for (let i = prefix; i < oldChangedEnd; i += 1) {
    lines.push(`-${oldLines[i]}`);
  }
  for (let i = prefix; i < newChangedEnd; i += 1) {
    lines.push(`+${newLines[i]}`);
  }
  for (let i = oldChangedEnd; i < hunkOldEnd; i += 1) {
    lines.push(` ${oldLines[i]}`);
  }

  let diff = lines.join('\n');
  if (Buffer.byteLength(diff, 'utf8') > maxBytes) {
    diff = `${diff.slice(0, maxBytes)}\n... [diff truncated]`;
  }
  return diff;
}

function splitLines(text) {
  if (text === '') return [];
  const normalized = text.replace(/\r\n/g, '\n');
  const parts = normalized.split('\n');
  if (parts.length > 0 && parts[parts.length - 1] === '') {
    parts.pop();
  }
  return parts;
}

function buildWhitelistedEnv(sourceEnv = process.env) {
  const allowList = IS_WIN ? ENV_WHITELIST_WIN : ENV_WHITELIST_POSIX;
  const lookup = new Map();
  for (const [key, value] of Object.entries(sourceEnv || {})) {
    if (typeof value !== 'string') continue;
    const lookupKey = IS_WIN ? key.toUpperCase() : key;
    if (!lookup.has(lookupKey)) {
      lookup.set(lookupKey, value);
    }
  }

  const safeEnv = {};
  for (const key of allowList) {
    const lookupKey = IS_WIN ? key.toUpperCase() : key;
    if (lookup.has(lookupKey)) {
      safeEnv[key] = lookup.get(lookupKey);
    }
  }
  return safeEnv;
}

function killProcessTree(child) {
  if (!child || child.pid == null) return;
  if (IS_WIN) {
    const systemRoot = process.env.SystemRoot || process.env.SYSTEMROOT || process.env.WINDIR || 'C:\\Windows';
    const taskkillPath = path.join(systemRoot, 'System32', 'taskkill.exe');
    try {
      const killer = spawn(taskkillPath, ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', () => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      });
      killer.unref();
    } catch {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }
    return;
  }

  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
  }
}

async function handleListFiles({ args, rootReal, signal }) {
  if (signal?.aborted) {
    return { status: 'cancelled', output: 'Operation cancelled' };
  }
  const rawPath = args?.path === undefined || args?.path === '' ? '.' : args.path;
  const resolved = await resolveWorkspacePath(rootReal, rawPath, { allowMissing: false });
  const targetStat = await fs.stat(resolved.resolvedPath);
  if (!targetStat.isDirectory()) {
    return { status: 'error', output: `Not a directory: ${resolved.relPath}` };
  }

  const dirents = await fs.readdir(resolved.resolvedPath, { withFileTypes: true });
  dirents.sort((a, b) => a.name.localeCompare(b.name));

  const entries = [];
  let omitted = 0;

  for (const dirent of dirents) {
    if (signal?.aborted) {
      return { status: 'cancelled', output: 'Operation cancelled' };
    }
    const childRel = resolved.relPath === '.' ? dirent.name : `${resolved.relPath}/${dirent.name}`;
    if (checkSensitiveRelativePath(childRel)) {
      continue;
    }

    let isDir = dirent.isDirectory();
    if (dirent.isSymbolicLink()) {
      const childFull = path.join(resolved.resolvedPath, dirent.name);
      try {
        const childReal = await fs.realpath(childFull);
        if (!isInsideRoot(rootReal, childReal)) {
          continue;
        }
        const realRel = toPosixRelative(rootReal, childReal);
        if (checkSensitiveRelativePath(realRel)) {
          continue;
        }
        const st = await fs.stat(childReal);
        isDir = st.isDirectory();
      } catch {
        // Broken symlink: do not follow or expose out-of-workspace targets.
        continue;
      }
    }

    if (entries.length >= DEFAULT_MAX_LIST_ENTRIES) {
      omitted += 1;
      continue;
    }
    entries.push(isDir ? `${dirent.name}/` : dirent.name);
  }

  if (omitted > 0) {
    entries.push(`... (${omitted} more entries omitted)`);
  }

  return {
    status: 'success',
    output: entries.length > 0 ? entries.join('\n') : '(empty directory)',
  };
}

async function handleReadFile({ args, rootReal, signal }) {
  if (signal?.aborted) {
    return { status: 'cancelled', output: 'Operation cancelled' };
  }
  if (typeof args?.path !== 'string' || !args.path.trim()) {
    return { status: 'error', output: 'read_file requires a non-empty string path' };
  }
  const resolved = await resolveWorkspacePath(rootReal, args.path, { allowMissing: false });
  const { buffer, totalSize, truncated } = await readBoundedFile(resolved.resolvedPath, DEFAULT_MAX_READ_BYTES);
  if (signal?.aborted) {
    return { status: 'cancelled', output: 'Operation cancelled' };
  }
  if (isLikelyBinary(buffer)) {
    return { status: 'error', output: `Cannot read binary file: ${resolved.relPath}` };
  }

  let content = buffer.toString('utf8');
  if (truncated) {
    content += `\n... [truncated: showed first ${DEFAULT_MAX_READ_BYTES} of ${totalSize} bytes]`;
  }
  return { status: 'success', output: content };
}

async function handleEditFile({ args, rootReal, mode, signal, approve }) {
  if (signal?.aborted) {
    return { status: 'cancelled', output: 'Operation cancelled' };
  }
  if (mode !== 'manual') {
    return { status: 'error', output: 'edit_file is not allowed outside manual approval mode' };
  }
  if (typeof approve !== 'function') {
    return { status: 'error', output: 'Approval handler is required for edit_file' };
  }
  if (typeof args?.path !== 'string' || !args.path.trim()) {
    return { status: 'error', output: 'edit_file requires a non-empty string path' };
  }
  if (args.oldText !== undefined && typeof args.oldText !== 'string') {
    return { status: 'error', output: 'edit_file requires oldText to be a string' };
  }
  if (typeof args.newText !== 'string') {
    return { status: 'error', output: 'edit_file requires newText to be a string' };
  }

  const oldText = args.oldText ?? '';
  const newText = args.newText;

  // Pre-approval resolution and snapshot.
  const preResolved = await resolveWorkspacePath(rootReal, args.path, {
    allowMissing: true,
    disallowSymlinkTarget: true,
  });

  let existed = false;
  let beforeHash = null;
  let beforeText = '';
  let nextText = newText;

  if (preResolved.exists) {
    if (!preResolved.lstat.isFile()) {
      return { status: 'error', output: `Target path is not a regular file: ${preResolved.relPath}` };
    }
    if (oldText.length === 0) {
      return {
        status: 'error',
        output: `File already exists (${preResolved.relPath}); provide non-empty oldText to edit an existing file`,
      };
    }

    const { buffer, truncated } = await readBoundedFile(preResolved.resolvedPath, DEFAULT_MAX_EDIT_BYTES);
    if (truncated) {
      return {
        status: 'error',
        output: `File exceeds maximum editable size (${DEFAULT_MAX_EDIT_BYTES} bytes): ${preResolved.relPath}`,
      };
    }
    if (isLikelyBinary(buffer)) {
      return { status: 'error', output: `Cannot edit binary file: ${preResolved.relPath}` };
    }

    existed = true;
    beforeHash = sha256Buffer(buffer);
    beforeText = buffer.toString('utf8');
    if (!Buffer.from(beforeText, 'utf8').equals(buffer)) {
      return { status: 'error', output: 'Cannot safely edit a non-UTF-8 file' };
    }

    const firstIndex = beforeText.indexOf(oldText);
    if (firstIndex === -1) {
      return { status: 'error', output: `oldText not found in ${preResolved.relPath}` };
    }
    const secondIndex = beforeText.indexOf(oldText, firstIndex + 1);
    if (secondIndex !== -1) {
      return {
        status: 'error',
        output: `oldText matched multiple locations in ${preResolved.relPath}; provide more surrounding context`,
      };
    }
    nextText = beforeText.slice(0, firstIndex) + newText + beforeText.slice(firstIndex + oldText.length);
  } else {
    if (oldText.length > 0) {
      return {
        status: 'error',
        output: `File does not exist (${preResolved.relPath}); oldText must be empty to create a new file`,
      };
    }
    existed = false;
    nextText = newText;
  }

  if (Buffer.byteLength(nextText, 'utf8') > DEFAULT_MAX_EDIT_BYTES) {
    return { status: 'error', output: 'Result exceeds the editable size limit' };
  }
  const diffPreview = buildUnifiedDiff(preResolved.relPath, beforeText, nextText, { isNew: !existed });
  const approval = await awaitApprovalWithSignal(
    approve,
    {
      summary: existed ? `Edit ${preResolved.relPath}` : `Create ${preResolved.relPath}`,
      diffPreview,
      input: {
        path: preResolved.relPath,
        oldText,
        newText,
      },
    },
    signal,
  );

  if (approval.cancelled || signal?.aborted) {
    return { status: 'cancelled', output: `Edit cancelled for ${preResolved.relPath}` };
  }
  if (!approval.allowed) {
    return { status: 'error', output: `Edit denied for ${preResolved.relPath}` };
  }

  // Post-approval re-validation and conflict verification.
  const postResolved = await resolveWorkspacePath(rootReal, args.path, {
    allowMissing: true,
    disallowSymlinkTarget: true,
  });

  if (postResolved.relPath !== preResolved.relPath) {
    return {
      status: 'error',
      output: `Conflict: target path resolution changed during approval (${preResolved.relPath} -> ${postResolved.relPath})`,
    };
  }

  if (!existed) {
    if (postResolved.exists) {
      return {
        status: 'error',
        output: `Conflict: ${preResolved.relPath} was created concurrently during approval; refusing to overwrite`,
      };
    }

    const parentDir = path.dirname(postResolved.resolvedPath);
    await fs.mkdir(parentDir, { recursive: true });

    // Re-verify parent directory realpath after mkdir.
    const parentReal = await fs.realpath(parentDir);
    if (!isInsideRoot(rootReal, parentReal)) {
      return { status: 'error', output: `Parent directory escapes workspace: ${preResolved.relPath}` };
    }
    const parentRel = toPosixRelative(rootReal, parentReal);
    const parentPolicyErr = checkSensitiveRelativePath(parentRel);
    if (parentPolicyErr) {
      return { status: 'error', output: parentPolicyErr };
    }

    const finalTarget = path.join(parentReal, path.basename(postResolved.resolvedPath));
    try {
      signal?.throwIfAborted();
      await fs.writeFile(finalTarget, nextText, { encoding: 'utf8', flag: 'wx' });
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        return {
          status: 'error',
          output: `Conflict: ${preResolved.relPath} was created concurrently during approval; refusing to overwrite`,
        };
      }
      throw err;
    }

    return {
      status: 'success',
      output: `Created ${preResolved.relPath}`,
      diff: diffPreview,
    };
  }

  // Existing file: verify it still exists, is the same real path, is not a symlink,
  // and its exact content hash matches pre-approval snapshot before writing on the same handle.
  if (!postResolved.exists || !postResolved.lstat.isFile()) {
    return {
      status: 'error',
      output: `Conflict: ${preResolved.relPath} was removed or replaced during approval`,
    };
  }
  if (normalizeForCompare(postResolved.resolvedPath) !== normalizeForCompare(preResolved.resolvedPath)) {
    return {
      status: 'error',
      output: `Conflict: ${preResolved.relPath} resolved to a different target during approval`,
    };
  }

  // Stage next to the destination so a failed write cannot truncate the user's file.
  const target = postResolved.resolvedPath;
  const staging = path.join(path.dirname(target), '.hm-edit-' + randomUUID());
  const fh = await fs.open(target, 'r+');
  let staged = false;
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.nlink !== 1) {
      return {
        status: 'error',
        output: `Conflict: ${preResolved.relPath} is not a single regular file`,
      };
    }
    if (st.size > DEFAULT_MAX_EDIT_BYTES) {
      return {
        status: 'error',
        output: `Conflict: ${preResolved.relPath} was modified concurrently during approval`,
      };
    }
    signal?.throwIfAborted();
    const replacement = await fs.open(staging, 'wx', st.mode & 0o777);
    staged = true;
    try {
      await replacement.writeFile(nextText, 'utf8');
      await replacement.sync();
    } finally {
      await replacement.close();
    }
    const currentBuf = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const { bytesRead } = await fh.read(currentBuf, offset, st.size - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const exactBuf = currentBuf.subarray(0, offset);
    const finalStat = await fs.lstat(target);
    if (sha256Buffer(exactBuf) !== beforeHash || finalStat.size !== st.size ||
        finalStat.dev !== st.dev || finalStat.ino !== st.ino || finalStat.mtimeMs !== st.mtimeMs) {
      return {
        status: 'error',
        output: `Conflict: ${preResolved.relPath} was modified concurrently during approval; refusing to overwrite`,
      };
    }

    // Windows cannot replace the destination while it is open for writing.
    await fh.close();
    signal?.throwIfAborted();
    await fs.rename(staging, target);
    staged = false;
  } finally {
    if (fh.fd !== -1) await fh.close();
    if (staged) await fs.unlink(staging);
  }

  return {
    status: 'success',
    output: `Edited ${preResolved.relPath}`,
    diff: diffPreview,
  };
}

async function safeCaptureEvidenceSnapshot(captureFn, rootReal, options) {
  try {
    const raw = await captureFn(rootReal, options);
    return sanitizeSnapshotResult(raw);
  } catch {
    return { status: 'unavailable', fileCount: 0, reason: 'snapshot_error' };
  }
}

async function handleRunCommand({
  args,
  rootReal,
  mode,
  signal,
  approve,
  onOutput,
  timeoutMs,
  maxOutputBytes,
  captureCommandEvidence,
  captureSnapshot,
  snapshotOptions,
  onCommandSettled,
}) {
  if (signal?.aborted) {
    return { status: 'cancelled', output: 'Command cancelled' };
  }
  if (mode !== 'manual') {
    return { status: 'error', output: 'run_command is not allowed outside manual approval mode' };
  }
  if (typeof approve !== 'function') {
    return { status: 'error', output: 'Approval handler is required for run_command' };
  }
  if (typeof args?.command !== 'string' || !args.command.trim()) {
    return { status: 'error', output: 'run_command requires a non-empty string command' };
  }
  const command = args.command;
  if (command.includes('\0')) {
    return { status: 'error', output: 'Command contains invalid NUL byte' };
  }
  if (command.length > MAX_COMMAND_LENGTH) {
    return { status: 'error', output: `Command exceeds maximum length (${MAX_COMMAND_LENGTH} characters)` };
  }

  const effectiveTimeoutMs =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.min(Math.max(Math.floor(timeoutMs), 50), 300_000)
      : DEFAULT_COMMAND_TIMEOUT_MS;

  const effectiveMaxOutputBytes =
    typeof maxOutputBytes === 'number' && Number.isFinite(maxOutputBytes) && maxOutputBytes > 0
      ? Math.min(Math.max(Math.floor(maxOutputBytes), 64), 1024 * 1024)
      : DEFAULT_MAX_OUTPUT_BYTES;

  const approval = await awaitApprovalWithSignal(
    approve,
    {
      summary: `Run command: ${command}`,
      input: {
        command,
        cwd: rootReal,
      },
    },
    signal,
  );

  if (approval.cancelled || signal?.aborted) {
    return { status: 'cancelled', output: 'Command cancelled' };
  }
  if (!approval.allowed) {
    return { status: 'error', output: 'Command denied by user approval' };
  }

  const shouldCaptureEvidence =
    captureCommandEvidence === true ||
    (captureCommandEvidence === undefined && typeof captureSnapshot === 'function');
  const snapshotFn = typeof captureSnapshot === 'function' ? captureSnapshot : captureWorkspaceSnapshot;
  const notifyCommandSettled = (info) => {
    if (typeof onCommandSettled !== 'function') return;
    try {
      onCommandSettled(info);
    } catch {
      // Listener errors must not break command lifecycle.
    }
  };

  let beforeSnapshot = null;
  if (shouldCaptureEvidence) {
    beforeSnapshot = await safeCaptureEvidenceSnapshot(snapshotFn, rootReal, {
      ...snapshotOptions,
      signal,
    });
    if (signal?.aborted) {
      return { status: 'cancelled', output: 'Command cancelled' };
    }
  }

  const safeEnv = buildWhitelistedEnv(process.env);
  const runawayKillThreshold = Math.max(effectiveMaxOutputBytes * 4, effectiveMaxOutputBytes + 64 * 1024);

  let child;
  try {
    if (IS_WIN) {
      child = spawn(command, {
        cwd: rootReal,
        env: safeEnv,
        shell: true,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } else {
      child = spawn('/bin/sh', ['-c', command], {
        cwd: rootReal,
        env: safeEnv,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    }
  } catch (err) {
    notifyCommandSettled({ exitCode: null, outcome: 'spawn_error' });
    const spawnFailResult = {
      status: 'error',
      output: `Failed to spawn command: ${err?.message || 'unknown error'}`,
    };
    if (shouldCaptureEvidence) {
      const afterSnapshot = await safeCaptureEvidenceSnapshot(snapshotFn, rootReal, {
        ...snapshotOptions,
        signal,
      });
      spawnFailResult.commandEvidence = {
        version: 1,
        exitCode: null,
        outcome: 'spawn_error',
        before: beforeSnapshot,
        after: afterSnapshot,
      };
    }
    return spawnFailResult;
  }

  const execResult = await new Promise((resolve) => {
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let capturedBytes = 0;
    let totalReceivedBytes = 0;
    let truncated = false;
    let killedForOverflow = false;
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    const outputChunks = [];

    const emitChunk = (text, stream) => {
      if (!text) return;
      outputChunks.push(text);
      if (typeof onOutput === 'function') {
        try {
          onOutput(text, stream);
        } catch {
          // Listener errors must not break command lifecycle.
        }
      }
    };

    let killFallbackTimer = null;
    const terminateChild = () => {
      killProcessTree(child);
      if (!killFallbackTimer) {
        killFallbackTimer = setTimeout(() => {
          if (settled) return;
          try { child.stdout?.destroy(); } catch { /* ignore */ }
          try { child.stderr?.destroy(); } catch { /* ignore */ }
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          finalize(undefined, 'SIGKILL', null);
        }, 1500);
        killFallbackTimer.unref?.();
      }
    };

    const handleStreamData = (chunk, stream, decoder) => {
      if (settled || cancelled || timedOut) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalReceivedBytes += buf.length;

      if (capturedBytes < effectiveMaxOutputBytes) {
        const remaining = effectiveMaxOutputBytes - capturedBytes;
        const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
        capturedBytes += slice.length;
        const decoded = decoder.write(slice);
        emitChunk(decoded, stream);
        if (buf.length > remaining) {
          truncated = true;
        }
      } else {
        truncated = true;
      }

      if (truncated && !killedForOverflow && totalReceivedBytes > runawayKillThreshold) {
        killedForOverflow = true;
        terminateChild();
      }
    };

    child.stdout?.on('data', (chunk) => handleStreamData(chunk, 'stdout', stdoutDecoder));
    child.stderr?.on('data', (chunk) => handleStreamData(chunk, 'stderr', stderrDecoder));

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      terminateChild();
    }, effectiveTimeoutMs);
    timer.unref?.();

    const onAbort = () => {
      if (settled) return;
      cancelled = true;
      terminateChild();
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    const finalize = (code, termSignal, spawnErr) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killFallbackTimer) {
        clearTimeout(killFallbackTimer);
        killFallbackTimer = null;
      }
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }

      // Flush remaining UTF-8 bytes if not truncated/cancelled.
      if (!truncated && !cancelled && !timedOut) {
        const tailOut = stdoutDecoder.end();
        const tailErr = stderrDecoder.end();
        if (tailOut) emitChunk(tailOut, 'stdout');
        if (tailErr) emitChunk(tailErr, 'stderr');
      }

      const wasCancelled = cancelled || Boolean(signal?.aborted);
      const notes = [];
      if (truncated) {
        notes.push(`[output truncated at ${effectiveMaxOutputBytes} bytes]`);
      }
      if (killedForOverflow) {
        notes.push('[command terminated: output limit exceeded]');
      }
      if (spawnErr) {
        notes.push(`[spawn error: ${spawnErr.message || String(spawnErr)}]`);
      }
      if (wasCancelled) {
        notes.push('[command cancelled]');
      } else if (timedOut) {
        notes.push(`[command timed out after ${effectiveTimeoutMs}ms]`);
      } else if (typeof code === 'number') {
        notes.push(`[exit code: ${code}]`);
      } else if (termSignal) {
        notes.push(`[terminated by signal: ${termSignal}]`);
      }

      const body = outputChunks.join('');
      const suffix = notes.join('\n');
      const output = body
        ? (body.endsWith('\n') ? `${body}${suffix}` : `${body}\n${suffix}`)
        : suffix;

      const exitCode = typeof code === 'number' ? code : undefined;
      let outcome;
      let evidenceExitCode;
      if (spawnErr) {
        outcome = 'spawn_error';
        evidenceExitCode = null;
      } else if (wasCancelled) {
        outcome = 'cancelled';
        evidenceExitCode = null;
      } else if (timedOut) {
        outcome = 'timeout';
        evidenceExitCode = null;
      } else if (killedForOverflow) {
        outcome = 'output_limit';
        evidenceExitCode = null;
      } else if (typeof code === 'number') {
        outcome = 'exited';
        evidenceExitCode = code;
      } else {
        outcome = 'unknown';
        evidenceExitCode = null;
      }

      let status;
      if (wasCancelled) {
        status = 'cancelled';
      } else if (spawnErr || timedOut || killedForOverflow || exitCode !== 0) {
        status = 'error';
      } else {
        status = 'success';
      }

      notifyCommandSettled({ exitCode: evidenceExitCode, outcome });

      resolve({
        status,
        output,
        exitCode,
        outcome,
        evidenceExitCode,
      });
    };

    child.on('error', (err) => finalize(undefined, undefined, err));
    child.on('close', (code, termSignal) => finalize(code, termSignal, null));
  });

  const finalResult = {
    status: execResult.status,
    output: execResult.output,
    exitCode: execResult.exitCode,
  };

  if (shouldCaptureEvidence) {
    const afterSnapshot = await safeCaptureEvidenceSnapshot(snapshotFn, rootReal, {
      ...snapshotOptions,
      signal,
    });
    finalResult.commandEvidence = {
      version: 1,
      exitCode: execResult.evidenceExitCode,
      outcome: execResult.outcome,
      before: beforeSnapshot,
      after: afterSnapshot,
    };
  }

  return finalResult;
}

/**
 * Executes one of the built-in HM CLI tools with workspace confinement,
 * permission enforcement, concurrent-edit protection, and credential isolation.
 */
export async function executeTool({
  name,
  args,
  cwd,
  mode,
  signal,
  approve,
  onOutput,
  timeoutMs,
  maxOutputBytes,
  captureCommandEvidence,
  captureSnapshot,
  snapshotOptions,
  onCommandSettled,
} = {}) {
  if (signal?.aborted) {
    return { status: 'cancelled', output: 'Operation cancelled' };
  }

  if (typeof name !== 'string' || !name) {
    return { status: 'error', output: 'Tool name is required' };
  }

  const safeArgs = args === undefined ? {} : args;
  if (!isPlainObject(safeArgs)) {
    return { status: 'error', output: 'Tool arguments must be a JSON object' };
  }

  let rootReal;
  try {
    rootReal = await resolveWorkspaceRoot(cwd);
  } catch (err) {
    return { status: 'error', output: err?.message || 'Invalid working directory' };
  }

  try {
    switch (name) {
      case 'list_files':
        return await handleListFiles({ args: safeArgs, rootReal, signal });
      case 'read_file':
        return await handleReadFile({ args: safeArgs, rootReal, signal });
      case 'edit_file':
        return await handleEditFile({ args: safeArgs, rootReal, mode, signal, approve });
      case 'run_command':
        return await handleRunCommand({
          args: safeArgs,
          rootReal,
          mode,
          signal,
          approve,
          onOutput,
          timeoutMs,
          maxOutputBytes,
          captureCommandEvidence,
          captureSnapshot,
          snapshotOptions,
          onCommandSettled,
        });
      default:
        return { status: 'error', output: `Unknown tool: ${name}` };
    }
  } catch (err) {
    if (signal?.aborted) {
      return { status: 'cancelled', output: 'Operation cancelled' };
    }
    return {
      status: 'error',
      output: err?.message || String(err),
    };
  }
}
