import { createHash } from 'node:crypto';
import { constants as fsConstants, promises as fs } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const IS_WIN = process.platform === 'win32';
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;

export const DEFAULT_SNAPSHOT_LIMITS = Object.freeze({
  maxFiles: 4000,
  maxTotalBytes: 64 * 1024 * 1024,
  maxFileBytes: 4 * 1024 * 1024,
  maxDurationMs: 1500,
  maxDepth: 32,
});

const MAX_GIT_REF_BYTES = 4096;
const MAX_PACKED_REFS_BYTES = 4 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;

// Directories always skipped regardless of entry type (never followed, never read).
const ALWAYS_IGNORED_DIR_NAMES = new Set([
  '.git',
  '.hg',
  '.svn',
  '.harnessmate',
  'node_modules',
  '.pnpm-store',
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.azure',
  '.gcloud',
  '.vault',
]);

// Build output, cache, and virtual-env directories skipped when present as directories.
const BUILD_CACHE_DIR_NAMES = new Set([
  'bower_components',
  '.venv',
  'venv',
  '__pycache__',
  'dist',
  'build',
  'out',
  'coverage',
  '.nyc_output',
  '.cache',
  '.turbo',
  '.parcel-cache',
  '.vite',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.angular',
  '.gradle',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
]);

// Common sensitive files skipped to avoid hashing or touching secrets (mirrors tools.mjs).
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

// OS junk and incremental compiler cache files skipped as non-source artifacts.
const IGNORED_CACHE_FILE_NAMES = new Set([
  '.ds_store',
  'thumbs.db',
  '.eslintcache',
  '.stylelintcache',
]);

const SAFE_ENV_TEMPLATE_RE = /^\.env\.(example|sample|template)$/i;
const ENV_FILE_RE = /^\.env(\..+)?$/i;
const PRIVATE_KEY_NAME_RE = /^id_(rsa|dsa|ecdsa|ed25519|xmss)$/i;
const SENSITIVE_EXT_RE = /\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk|ovpn)$/i;
const IGNORED_CACHE_EXT_RE = /\.tsbuildinfo$/i;

const GIT_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const GIT_SYMREF_RE = /^ref:\s+(refs\/[A-Za-z0-9._/-]+)$/;

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function cleanSegment(segment) {
  const stripped = IS_WIN ? segment.replace(/[. ]+$/, '') : segment;
  return stripped.toLowerCase();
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

function isSensitiveConfigChild(parentNorm, childNorm) {
  return parentNorm === '.config' && (childNorm === 'gcloud' || childNorm === 'gh' || childNorm === 'helm');
}

function isSensitiveOrIgnoredFileName(norm) {
  if (SENSITIVE_FILE_NAMES.has(norm) || IGNORED_CACHE_FILE_NAMES.has(norm)) {
    return true;
  }
  if (ENV_FILE_RE.test(norm) && !SAFE_ENV_TEMPLATE_RE.test(norm)) {
    return true;
  }
  if (PRIVATE_KEY_NAME_RE.test(norm) || SENSITIVE_EXT_RE.test(norm) || IGNORED_CACHE_EXT_RE.test(norm)) {
    return true;
  }
  return false;
}

function resolveLimit(value, fallback, min = 1) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= min) {
    return Math.floor(value);
  }
  return fallback;
}

function sameFileIdentity(a, b) {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs
  );
}

async function readSmallRegularFileNoFollow(filePath, maxBytes, signal) {
  if (signal?.aborted) {
    return { status: 'cancelled' };
  }
  let lst;
  try {
    lst = await fs.lstat(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') return { status: 'missing' };
    return { status: 'error', reason: 'git_head_unreadable' };
  }
  if (lst.isSymbolicLink()) {
    return { status: 'partial', reason: 'symlink_skipped' };
  }
  if (!lst.isFile() || lst.size > maxBytes) {
    return { status: 'partial', reason: 'git_head_unreadable' };
  }

  let fh;
  try {
    fh = await fs.open(filePath, fsConstants.O_RDONLY | O_NOFOLLOW);
    const fst = await fh.stat();
    if (!fst.isFile() || !sameFileIdentity(lst, fst)) {
      return { status: 'partial', reason: 'concurrent_modification' };
    }
    const buf = Buffer.allocUnsafe(lst.size);
    let offset = 0;
    while (offset < lst.size) {
      if (signal?.aborted) return { status: 'cancelled' };
      const { bytesRead } = await fh.read(buf, offset, lst.size - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== lst.size) {
      return { status: 'partial', reason: 'concurrent_modification' };
    }
    const afterFst = await fh.stat();
    const afterLst = await fs.lstat(filePath);
    if (afterLst.isSymbolicLink() || !sameFileIdentity(lst, afterFst) || !sameFileIdentity(lst, afterLst)) {
      return { status: 'partial', reason: 'concurrent_modification' };
    }
    return { status: 'ok', text: buf.toString('utf8') };
  } catch (err) {
    if (err?.code === 'ELOOP') return { status: 'partial', reason: 'symlink_skipped' };
    if (err?.code === 'ENOENT') return { status: 'partial', reason: 'concurrent_modification' };
    return { status: 'partial', reason: 'git_head_unreadable' };
  } finally {
    if (fh) {
      try { await fh.close(); } catch { /* ignore */ }
    }
  }
}

async function resolveSafePathInsideDir(baseDir, segments, signal) {
  let current = baseDir;
  for (const segment of segments) {
    if (signal?.aborted) return { status: 'cancelled' };
    if (!segment || segment === '.' || segment === '..' || segment.includes('\\') || segment.includes('\0')) {
      return { status: 'partial', reason: 'git_head_unreadable' };
    }
    current = path.join(current, segment);
    let lst;
    try {
      lst = await fs.lstat(current);
    } catch (err) {
      if (err?.code === 'ENOENT') return { status: 'missing' };
      return { status: 'partial', reason: 'git_head_unreadable' };
    }
    if (lst.isSymbolicLink()) {
      return { status: 'partial', reason: 'symlink_skipped' };
    }
  }
  if (!isInsideRoot(baseDir, current)) {
    return { status: 'partial', reason: 'git_head_unreadable' };
  }
  return { status: 'ok', targetPath: current };
}

/**
 * Reads local Git HEAD identity using pure fs calls (never spawns git, never runs hooks/diff).
 * Strictly confined inside rootReal and never follows symlinks or junctions.
 */
async function readGitHeadMetadata(rootReal, signal) {
  if (signal?.aborted) return { status: 'cancelled' };
  const gitEntry = path.join(rootReal, '.git');
  let gitLst;
  try {
    gitLst = await fs.lstat(gitEntry);
  } catch (err) {
    if (err?.code === 'ENOENT') return { status: 'none' };
    return { status: 'partial', reason: 'git_head_unreadable' };
  }

  if (gitLst.isSymbolicLink()) {
    return { status: 'partial', reason: 'symlink_skipped' };
  }

  let gitDir = null;
  if (gitLst.isDirectory()) {
    gitDir = gitEntry;
  } else if (gitLst.isFile()) {
    // Worktree/submodule pointer file: only follow if target stays strictly inside rootReal.
    const ptr = await readSmallRegularFileNoFollow(gitEntry, MAX_GIT_REF_BYTES, signal);
    if (ptr.status !== 'ok') {
      return ptr.status === 'cancelled' ? ptr : { status: 'none' };
    }
    const firstLine = ptr.text.split(/\r?\n/, 1)[0]?.trim() ?? '';
    const match = /^gitdir:\s*(.+)$/i.exec(firstLine);
    if (!match) return { status: 'none' };
    const candidate = path.resolve(rootReal, match[1].trim());
    if (!isInsideRoot(rootReal, candidate)) {
      // Do not escape workspace root to read external worktree gitdirs.
      return { status: 'none' };
    }
    const relSegments = path.relative(rootReal, candidate).split(path.sep).filter(Boolean);
    const resolved = await resolveSafePathInsideDir(rootReal, relSegments, signal);
    if (resolved.status !== 'ok') {
      return resolved.status === 'missing' ? { status: 'none' } : resolved;
    }
    try {
      const dirLst = await fs.lstat(resolved.targetPath);
      if (!dirLst.isDirectory() || dirLst.isSymbolicLink()) {
        return { status: 'none' };
      }
      gitDir = resolved.targetPath;
    } catch {
      return { status: 'none' };
    }
  } else {
    return { status: 'none' };
  }

  const headRead = await readSmallRegularFileNoFollow(path.join(gitDir, 'HEAD'), MAX_GIT_REF_BYTES, signal);
  if (headRead.status === 'missing') return { status: 'none' };
  if (headRead.status !== 'ok') return headRead;

  const headLine = headRead.text.split(/\r?\n/, 1)[0]?.trim() ?? '';
  if (GIT_OID_RE.test(headLine)) {
    return { status: 'ok', token: `detached:${headLine.toLowerCase()}` };
  }

  const symMatch = GIT_SYMREF_RE.exec(headLine);
  if (!symMatch) {
    return { status: 'partial', reason: 'git_head_unreadable' };
  }

  const refName = symMatch[1];
  const refSegments = refName.split('/');
  const resolvedRef = await resolveSafePathInsideDir(gitDir, refSegments, signal);
  if (resolvedRef.status === 'ok') {
    const looseRead = await readSmallRegularFileNoFollow(resolvedRef.targetPath, MAX_GIT_REF_BYTES, signal);
    if (looseRead.status === 'ok') {
      const oid = looseRead.text.split(/\r?\n/, 1)[0]?.trim() ?? '';
      if (GIT_OID_RE.test(oid)) {
        return { status: 'ok', token: `ref:${refName}:${oid.toLowerCase()}` };
      }
      return { status: 'partial', reason: 'git_head_unreadable' };
    }
    if (looseRead.status !== 'missing') return looseRead;
  } else if (resolvedRef.status !== 'missing') {
    return resolvedRef;
  }

  // Fallback to packed-refs for packed branches.
  const packedRead = await readSmallRegularFileNoFollow(
    path.join(gitDir, 'packed-refs'),
    MAX_PACKED_REFS_BYTES,
    signal,
  );
  if (packedRead.status === 'ok') {
    const lines = packedRead.text.split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith('^')) continue;
      const spaceIdx = line.indexOf(' ');
      if (spaceIdx <= 0) continue;
      const oid = line.slice(0, spaceIdx);
      const targetRef = line.slice(spaceIdx + 1).trim();
      if (targetRef === refName && GIT_OID_RE.test(oid)) {
        return { status: 'ok', token: `ref:${refName}:${oid.toLowerCase()}` };
      }
    }
  } else if (packedRead.status !== 'missing') {
    return packedRead;
  }

  // Valid symbolic HEAD pointing to an unborn branch (e.g. freshly initialized repo).
  return { status: 'ok', token: `ref:${refName}:unborn` };
}

/**
 * Strips any unexpected fields from a snapshot object so only the documented schema is exposed.
 */
export function sanitizeSnapshotResult(raw) {
  if (!raw || typeof raw !== 'object') {
    return { status: 'unavailable', fileCount: 0, reason: 'snapshot_error' };
  }
  const fileCount = Number.isInteger(raw.fileCount) && raw.fileCount >= 0 ? raw.fileCount : 0;
  if (raw.status === 'complete' && typeof raw.digest === 'string' && raw.digest.length > 0) {
    return { status: 'complete', digest: raw.digest, fileCount };
  }
  if (raw.status === 'partial') {
    return {
      status: 'partial',
      fileCount,
      reason: typeof raw.reason === 'string' && raw.reason.length > 0 ? raw.reason : 'partial_snapshot',
    };
  }
  return {
    status: 'unavailable',
    fileCount: 0,
    reason: typeof raw.reason === 'string' && raw.reason.length > 0 ? raw.reason : 'snapshot_error',
  };
}

/**
 * Captures a deterministic, read-only SHA-256 workspace input snapshot using Node built-ins only.
 *
 * Included scope:
 * - Tracked and untracked regular source, config, lockfile, and template files (e.g. .env.example).
 * - Local Git HEAD identity (branch ref + OID or detached OID) when .git is locally readable inside cwd.
 *
 * Excluded scope (by rule, still yields status='complete'):
 * - .git, .hg, .svn, .harnessmate, node_modules, .pnpm-store, build/cache/venv outputs,
 *   OS/compiler cache junk (.DS_Store, Thumbs.db, *.tsbuildinfo, .eslintcache),
 *   and common sensitive directories/files (.env*, credentials, private keys, .ssh/.aws/etc.).
 *
 * Conservative degradation (never throws, never reports complete on uncertainty):
 * - Symlinks/junctions are never followed; encountering one at a non-ignored path marks 'partial'.
 * - Exceeding file count, total bytes, per-file bytes, depth, or time budgets marks 'partial'.
 * - Permission/read failures or concurrent file/directory mutations during scan mark 'partial'.
 * - Invalid/unreadable workspace root or pre-scan cancellation marks 'unavailable'.
 *
 * @param {string} cwd
 * @param {{
 *   signal?: AbortSignal,
 *   maxFiles?: number,
 *   maxTotalBytes?: number,
 *   maxFileBytes?: number,
 *   maxDurationMs?: number,
 *   maxDepth?: number,
 * }} [options]
 * @returns {Promise<{ status: 'complete' | 'partial' | 'unavailable', digest?: string, fileCount: number, reason?: string }>}
 */
export async function captureWorkspaceSnapshot(cwd, options = {}) {
  const signal = options?.signal;
  if (signal?.aborted) {
    return { status: 'unavailable', fileCount: 0, reason: 'cancelled' };
  }

  if (typeof cwd !== 'string' || !cwd.trim() || cwd.includes('\0')) {
    return { status: 'unavailable', fileCount: 0, reason: 'invalid_workspace' };
  }

  const maxFiles = resolveLimit(options?.maxFiles, DEFAULT_SNAPSHOT_LIMITS.maxFiles, 0);
  const maxTotalBytes = resolveLimit(options?.maxTotalBytes, DEFAULT_SNAPSHOT_LIMITS.maxTotalBytes, 0);
  const maxFileBytes = resolveLimit(options?.maxFileBytes, DEFAULT_SNAPSHOT_LIMITS.maxFileBytes, 0);
  const maxDurationMs = resolveLimit(options?.maxDurationMs, DEFAULT_SNAPSHOT_LIMITS.maxDurationMs, 0);
  const maxDepth = resolveLimit(options?.maxDepth, DEFAULT_SNAPSHOT_LIMITS.maxDepth, 0);

  let rootReal;
  try {
    rootReal = await fs.realpath(cwd);
    const rootStat = await fs.stat(rootReal);
    if (!rootStat.isDirectory()) {
      return { status: 'unavailable', fileCount: 0, reason: 'invalid_workspace' };
    }
  } catch (err) {
    if (err?.code === 'EACCES' || err?.code === 'EPERM') {
      return { status: 'unavailable', fileCount: 0, reason: 'root_unreadable' };
    }
    return { status: 'unavailable', fileCount: 0, reason: 'invalid_workspace' };
  }

  const deadline = performance.now() + maxDurationMs;
  const entries = [];
  let totalBytes = 0;
  let partialReason = null;
  let hardStop = false;

  const markPartial = (reason, stop = false) => {
    if (reason === 'cancelled') {
      partialReason = 'cancelled';
      hardStop = true;
      return;
    }
    if (!partialReason) {
      partialReason = reason;
    }
    if (stop) {
      hardStop = true;
    }
  };

  const checkBudget = () => {
    if (signal?.aborted) {
      markPartial('cancelled', true);
      return false;
    }
    if (performance.now() >= deadline) {
      markPartial('time_budget_exceeded', true);
      return false;
    }
    return !hardStop;
  };

  try {
    if (!checkBudget()) {
      return entries.length > 0 || partialReason !== 'cancelled'
        ? { status: partialReason === 'cancelled' ? 'unavailable' : 'partial', fileCount: entries.length, reason: partialReason }
        : { status: 'unavailable', fileCount: 0, reason: 'cancelled' };
    }

    const gitHead = await readGitHeadMetadata(rootReal, signal);
    if (gitHead.status === 'cancelled') {
      return { status: 'unavailable', fileCount: 0, reason: 'cancelled' };
    }
    if (gitHead.status === 'partial') {
      markPartial(gitHead.reason, false);
    }

    const hashRegularFile = async (fullPath, relPath, lst) => {
      if (!checkBudget()) return;

      if (entries.length >= maxFiles) {
        markPartial('max_files_exceeded', true);
        return;
      }
      if (lst.size > maxFileBytes) {
        markPartial('max_file_bytes_exceeded', false);
        return;
      }
      if (totalBytes + lst.size > maxTotalBytes) {
        markPartial('max_bytes_exceeded', true);
        return;
      }

      let fh;
      try {
        fh = await fs.open(fullPath, fsConstants.O_RDONLY | O_NOFOLLOW);
        const fst = await fh.stat();
        if (!fst.isFile() || !sameFileIdentity(lst, fst)) {
          markPartial('concurrent_modification', false);
          return;
        }

        const fileHasher = createHash('sha256');
        const chunkBuf = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, Math.max(lst.size, 1)));
        let fileRead = 0;

        while (true) {
          if (!checkBudget()) return;
          const { bytesRead } = await fh.read(chunkBuf, 0, chunkBuf.length, fileRead);
          if (bytesRead === 0) break;
          fileRead += bytesRead;
          if (fileRead > maxFileBytes) {
            markPartial('max_file_bytes_exceeded', false);
            return;
          }
          if (totalBytes + fileRead > maxTotalBytes) {
            markPartial('max_bytes_exceeded', true);
            return;
          }
          fileHasher.update(chunkBuf.subarray(0, bytesRead));
        }

        const afterFst = await fh.stat();
        const afterLst = await fs.lstat(fullPath);
        if (
          afterLst.isSymbolicLink() ||
          fileRead !== lst.size ||
          !sameFileIdentity(lst, afterFst) ||
          !sameFileIdentity(lst, afterLst)
        ) {
          markPartial('concurrent_modification', false);
          return;
        }

        totalBytes += fileRead;
        entries.push({
          relPath,
          size: fileRead,
          sha256: fileHasher.digest('hex'),
        });
      } catch (err) {
        if (err?.code === 'ELOOP') {
          markPartial('symlink_skipped', false);
        } else if (err?.code === 'ENOENT') {
          markPartial('concurrent_modification', false);
        } else {
          markPartial('read_error', false);
        }
      } finally {
        if (fh) {
          try { await fh.close(); } catch { /* ignore */ }
        }
      }
    };

    const walkDir = async (dirPath, relPrefix, parentNorm, depth) => {
      if (!checkBudget()) return;

      let dirBeforeStat;
      let dirents;
      try {
        dirBeforeStat = await fs.lstat(dirPath);
        if (depth > 0 && dirBeforeStat.isSymbolicLink()) {
          markPartial('symlink_skipped', false);
          return;
        }
        dirents = await fs.readdir(dirPath, { withFileTypes: true });
      } catch (err) {
        if (depth === 0) {
          throw err;
        }
        if (err?.code === 'ENOENT') {
          markPartial('concurrent_modification', false);
        } else {
          markPartial('read_error', false);
        }
        return;
      }

      dirents.sort((a, b) => compareCodeUnits(a.name, b.name));

      const subDirs = [];
      for (const dirent of dirents) {
        if (!checkBudget()) return;

        const name = dirent.name;
        const norm = cleanSegment(name);

        if (ALWAYS_IGNORED_DIR_NAMES.has(norm) || isSensitiveConfigChild(parentNorm, norm)) {
          continue;
        }

        // Skip known build/cache directories when they are regular directories.
        if (BUILD_CACHE_DIR_NAMES.has(norm) && dirent.isDirectory() && !dirent.isSymbolicLink()) {
          continue;
        }

        const fullPath = path.join(dirPath, name);
        const relPath = relPrefix ? `${relPrefix}/${name}` : name;

        let lst;
        try {
          lst = await fs.lstat(fullPath);
        } catch (err) {
          if (err?.code === 'ENOENT') {
            markPartial('concurrent_modification', false);
          } else {
            markPartial('read_error', false);
          }
          continue;
        }

        if (lst.isSymbolicLink()) {
          // Never follow symlinks or Windows directory junctions.
          markPartial('symlink_skipped', false);
          continue;
        }

        if (lst.isDirectory()) {
          if (BUILD_CACHE_DIR_NAMES.has(norm)) {
            continue;
          }
          if (depth + 1 > maxDepth) {
            markPartial('max_depth_exceeded', false);
            continue;
          }
          subDirs.push({ fullPath, relPath, norm });
          continue;
        }

        if (lst.isFile()) {
          if (isSensitiveOrIgnoredFileName(norm)) {
            continue;
          }
          await hashRegularFile(fullPath, relPath, lst);
          continue;
        }

        // FIFOs, sockets, device nodes, etc.
        markPartial('unsupported_entry', false);
      }

      if (!hardStop) {
        try {
          const dirAfterStat = await fs.lstat(dirPath);
          if (
            (depth > 0 && dirAfterStat.isSymbolicLink()) ||
            dirAfterStat.dev !== dirBeforeStat.dev ||
            dirAfterStat.ino !== dirBeforeStat.ino ||
            dirAfterStat.mtimeMs !== dirBeforeStat.mtimeMs
          ) {
            markPartial('concurrent_modification', false);
          }
        } catch {
          markPartial('concurrent_modification', false);
        }
      }

      for (const sub of subDirs) {
        if (!checkBudget()) return;
        await walkDir(sub.fullPath, sub.relPath, sub.norm, depth + 1);
      }
    };

    try {
      await walkDir(rootReal, '', '', 0);
    } catch (err) {
      if (err?.code === 'EACCES' || err?.code === 'EPERM') {
        return { status: 'unavailable', fileCount: 0, reason: 'root_unreadable' };
      }
      return { status: 'unavailable', fileCount: 0, reason: 'snapshot_error' };
    }

    if (signal?.aborted) {
      markPartial('cancelled', true);
    }

    if (partialReason) {
      if (partialReason === 'cancelled' && entries.length === 0) {
        return { status: 'unavailable', fileCount: 0, reason: 'cancelled' };
      }
      return {
        status: 'partial',
        fileCount: entries.length,
        reason: partialReason,
      };
    }

    entries.sort((a, b) => compareCodeUnits(a.relPath, b.relPath));

    const digestHasher = createHash('sha256');
    digestHasher.update('hm-workspace-snapshot-v1\n');
    digestHasher.update(gitHead.status === 'ok' ? `git:${gitHead.token}\n` : 'git:none\n');
    digestHasher.update(`files:${entries.length}\n`);
    for (const entry of entries) {
      digestHasher.update(`file\0${entry.relPath}\0${entry.size}\0${entry.sha256}\n`);
    }

    return {
      status: 'complete',
      digest: digestHasher.digest('hex'),
      fileCount: entries.length,
    };
  } catch {
    if (entries.length > 0) {
      return { status: 'partial', fileCount: entries.length, reason: 'snapshot_error' };
    }
    return { status: 'unavailable', fileCount: 0, reason: 'snapshot_error' };
  }
}
