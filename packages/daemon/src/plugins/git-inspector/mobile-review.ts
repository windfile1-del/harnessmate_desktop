import type { GitFileChange } from '@harnessmate/protocol';
import { runGitFull } from '../../core/git-service.js';
import { permittedReviewPath, scrubText, snapshotReviewFile as snapshot } from '../../core/paired-review-policy.js';

const MAX_ROWS = 400;
const MAX_TEXT = 96 * 1024;
const MAX_GIT_BYTES = 2 * 1024 * 1024;
const gitFlags = ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false'];
const diffArgs = ['diff', '--relative', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--ignore-submodules=all'];

interface TextPreview { relativePath: string; content: string; truncated: boolean; sizeBytes: number }
type Review = { kind: 'status' } | {
  kind: 'file' | 'diff';
  path: string;
  staged: boolean;
  read: (file: string) => Promise<TextPreview>;
};

async function git(cwd: string, args: string[]) {
  return runGitFull(cwd, [...gitFlags, ...args], {
    timeoutMs: 6500, maxBuffer: MAX_GIT_BYTES,
    env: { GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' },
  });
}

function readRows(raw: string, root: string, prefix: string, only?: string) {
  const rows: GitFileChange[] = [];
  const seen = new Map<string, string | null>();
  let truncated = false;
  let hidden = 0;
  for (const row of raw.split('\0')) {
    if (!row || row.length < 4 || row[2] !== ' ') continue;
    const full = row.slice(3);
    if (!full.startsWith(prefix)) continue;
    const name = full.slice(prefix.length);
    if (only !== undefined && name !== only) continue;
    if (rows.length >= MAX_ROWS) { truncated = true; break; }
    if (!seen.has(name)) seen.set(name, snapshot(root, name));
    const state = seen.get(name);
    if (!state) { hidden++; continue; }
    const pair = row.slice(0, 2);
    const add = (status: GitFileChange['status'], staged: boolean) => {
      if (state === 'missing' && status !== 'deleted' && !staged) return;
      if (rows.length >= MAX_ROWS) { truncated = true; return; }
      rows.push({ path: name, status, staged });
    };
    if (pair === '??') add('untracked', false);
    else if (pair.includes('U') || pair === 'AA' || pair === 'DD') add('conflicted', false);
    else {
      for (const [i, code] of [...pair].entries()) {
        if (code === ' ' || code === '?' || code === '!') continue;
        add(code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'modified', i === 0);
      }
    }
  }
  return { rows, hidden, truncated, seen };
}

async function annotate(cwd: string, rows: GitFileChange[], staged: boolean) {
  const files = rows.filter((row) => row.staged === staged && row.status !== 'untracked' && row.status !== 'conflicted');
  if (!files.length) return;
  // Avoid asking Git for per-file data for hidden paths; cap command line
  // length on Windows. Missing counts are unknown, not fabricated zeroes.
  const byPath = new Map(files.map((item) => [item.path, item]));
  const names: string[] = [];
  let bytes = 0;
  for (const file of files) {
    bytes += file.path.length + 6;
    if (bytes > 24_000) break;
    names.push(file.path);
  }
  const counts = await git(cwd, [...diffArgs, '--numstat', '-z', ...(staged ? ['--cached'] : []), '--', ...names]);
  if (!counts.ok) return;
  for (const line of counts.stdout.split('\0')) {
    const match = /^(\d+)\t(\d+)\t(.+)$/.exec(line);
    if (!match) continue;
    const row = byPath.get(match[3]!);
    if (row) {
      row.additions = Number(match[1]);
      row.deletions = Number(match[2]);
    }
  }
}

const failed = (issue: 'scope' | 'changed' | 'busy' | 'binary' | 'unavailable' | 'large') => ({ issue });

function toText(value: string) {
  if (value.includes('\uFFFD') || value.includes('\0') || /[\u0001-\u0008\u000e-\u001f]/.test(value)) return null;
  const filtered = scrubText(value);
  return { text: filtered.slice(0, MAX_TEXT), truncated: value.length > MAX_TEXT || filtered.length > MAX_TEXT, redacted: value !== filtered };
}

/**
 * Authenticated read-only review. No raw Git commands, patch application,
 * unbounded aggregate diff, arbitrary file preview, or HTML/asset previews.
 * Entries describe the session's working directory, not a single task's authorship.
 */
export async function reviewPairedChanges(cwd: string, request: Review) {
  if (request.kind !== 'status' && !permittedReviewPath(request.path)) return failed('scope');
  const head = await git(cwd, ['rev-parse', '--show-prefix']);
  if (!head.ok) {
    if (request.kind !== 'status' || !/not a git repository/i.test(head.stderr)) return failed('unavailable');
    return { git: { isGitRepo: false, branch: null, changes: [], diffStat: '非 Git 工作区', scope: 'workspace' } };
  }
  const prefix = head.stdout.replace(/\r?\n$/, '');
  const status = await git(cwd, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all',
    '--ignore-submodules=all', '--', request.kind === 'status' ? '.' : request.path]);
  if (!status.ok) return failed(status.errorCode === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'large' : 'unavailable');
  const { rows, hidden, truncated, seen } = readRows(status.stdout, cwd, prefix,
    request.kind === 'status' ? undefined : request.path);

  if (request.kind === 'status') {
    const [branch] = await Promise.all([
      git(cwd, ['symbolic-ref', '-q', '--short', 'HEAD']), annotate(cwd, rows, false), annotate(cwd, rows, true),
    ]);
    const count = new Set(rows.map((r) => r.path)).size;
    const plus = rows.reduce((n, r) => n + (r.additions ?? 0), 0);
    const minus = rows.reduce((n, r) => n + (r.deletions ?? 0), 0);
    const measurable = rows.some((r) => r.additions !== undefined);
    const diffStat = count + (truncated ? '+' : '') + ' 个文件' +
      (measurable ? ' · +' + plus + ' −' + minus : '') +
      (hidden ? ' · 已隐藏受限项' : '');
    return {
      git: { isGitRepo: true, scope: 'workspace', branch: branch.ok ? scrubText(branch.stdout.trim()).slice(0, 256) : null,
        changes: rows, truncated, hidden, diffStat },
    };
  }
  const row = rows.find((entry) => entry.path === request.path && (request.kind === 'file' ? entry.status !== 'deleted' : entry.staged === request.staged));
  const state = seen.get(request.path);
  if (!row || !state) return failed('changed');
  const stable = () => snapshot(cwd, request.path) === state;
  if (!stable()) return failed('busy');
  if (request.kind === 'file' || row.status === 'untracked') {
    if (state === 'missing') return failed('changed');
    const preview = await request.read(request.path);
    if (!stable() || preview.relativePath !== request.path) return failed('busy');
    const safe = toText(preview.content);
    if (!safe) return request.kind === 'file' ? failed('binary') : { diff: '', binary: true, truncated: false };
    const clipped = safe.truncated || preview.truncated;
    if (request.kind === 'file') {
      return { file: { relativePath: request.path, content: safe.text, sizeBytes: preview.sizeBytes,
        truncated: clipped, redacted: safe.redacted } };
    }
    const lines = safe.text.replace(/\r\n/g, '\n').split('\n');
    if (lines.at(-1) === '') lines.pop();
    const diff = ['--- /dev/null', '+++ b/' + request.path, '@@ -0,0 +1,' + lines.length + ' @@',
      ...lines.map((line) => '+' + line)].join('\n');
    return { diff: diff.slice(0, MAX_TEXT), binary: false, redacted: safe.redacted, truncated: clipped || diff.length > MAX_TEXT };
  }

  const patch = await git(cwd, [...diffArgs, ...(request.staged ? ['--cached'] : []), '--', request.path]);
  if (!patch.ok) return failed(patch.errorCode === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'large' : 'unavailable');
  if (!stable() || !patch.stdout) return failed('busy');
  const safe = toText(patch.stdout);
  if (!safe || /^Binary files .* differ$/m.test(patch.stdout)) return { diff: '', binary: true, truncated: false };
  return { diff: safe.text, binary: false, redacted: safe.redacted, truncated: safe.truncated };
}
