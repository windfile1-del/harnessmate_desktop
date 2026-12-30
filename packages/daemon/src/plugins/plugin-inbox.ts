import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import semver from 'semver';
import { PLUGIN_API_VERSION } from '@harnessmate/plugin-api';
import type { DesktopImportJobSnapshot } from './desktop-import-queue.js';
import { validatePluginUpdateCompat, type UpdateManifestMeta } from './desktop-plugin-edits.js';
import { readPluginPackage, type PluginPackage } from './plugin-package.js';
import { MAX_UI_ASSET_BYTES } from './plugin-ui.js';
import { extractSafeZipToCache } from './plugin-zip.js';

export const COMPAT_UI_ASSET_BYTES = 2 * 1024 * 1024;
const MAX_BATCH_UPDATE_BYTES = 192 * 1024 * 1024;
const INBOX_CONFIG_FILE = 'plugin-inbox.config.json';

export type InboxPackageStatus = 'ready' | 'up_to_date' | 'incompatible' | 'conflict' | 'invalid';
export type InboxPackageFormat = 'dir' | 'zip';
export type InboxPackageKind = 'update_bundle' | 'standalone';

export interface InboxPluginCheckItem {
  id: string;
  name?: string;
  kind: 'builtin_update' | 'standalone';
  status: InboxPackageStatus;
  fromVersion?: string;
  toVersion?: string;
  fromDigest?: string;
  baseDigest?: string;
  liveDigest?: string | null;
  toDigest?: string;
  executionMode?: string;
  maxAssetBytes?: number;
  maxAssetPath?: string;
  assetWarning?: string;
  reason?: string;
}

export interface InboxPackageReport {
  /** Path displayed to the user (the original directory or .zip file inside inboxDir). */
  sourcePath: string;
  /** Resolved package directory actually read by DesktopPluginEdits / PluginManager. */
  directory: string;
  name: string;
  kind: InboxPackageKind;
  format: InboxPackageFormat;
  status: InboxPackageStatus;
  version: string;
  notes?: string;
  createdAt?: string | number;
  targetHostVersion?: string;
  pluginApiVersion?: string;
  /** Digest used by install confirmation (update manifest SHA-256 or plugin package digest). */
  digest: string;
  /** Expected live digest token checked again before atomic commit. */
  expected: string | null;
  /** '@update' for batch update bundles, or the plugin ID for standalone/single-plugin packages. */
  reviewId: string;
  builtin: boolean;
  executionMode?: string;
  permissions: string[];
  plugins: InboxPluginCheckItem[];
  warnings: string[];
  reason?: string;
  sizeBytes: number;
  modifiedAt: number;
  job?: DesktopImportJobSnapshot;
}

export interface InboxHostBaseline {
  hostVersion: string;
  pluginApiVersion: string;
  maxUiAssetBytes: number;
  compatUiAssetBytes: number;
  safeMode: boolean;
  inboxDir: string;
  defaultInboxDir: string;
  isCustomDir: boolean;
}

export interface PluginInboxScanResult {
  hostBaseline: InboxHostBaseline;
  packages: InboxPackageReport[];
  readyCount: number;
  scannedAt: number;
}

export interface InboxLivePluginLookup {
  id: string;
  name: string;
  version: string;
  builtin: boolean;
  sourceKind?: 'kernel' | 'bundled' | 'installed' | 'dev';
  digest?: string;
  executionMode?: string;
  release?: string;
  isWatchingWorkdir: boolean;
  isDevWatcherActive: boolean;
}

export interface InspectInboxContext {
  dataDir: string;
  inboxDir: string;
  defaultInboxDir: string;
  isCustomDir: boolean;
  bundledPluginsDir?: string;
  hostVersion: string;
  safeMode: boolean;
  getLivePlugin: (id: string) => InboxLivePluginLookup | undefined;
  validateStandalone?: (pack: PluginPackage) => void;
  jobs?: readonly DesktopImportJobSnapshot[];
}

function isIgnoredEntry(name: string): boolean {
  if (!name || name.startsWith('.')) return true;
  if (/\.(?:tmp|part|crdownload|swp)$/i.test(name)) return true;
  return false;
}

function isWithin(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`));
}

function computeUiAssetStats(pack: PluginPackage): {
  maxAssetBytes: number;
  maxAssetPath?: string;
  assetWarning?: string;
} {
  const uiPaths = new Set<string>();
  for (const slot of pack.manifest.contributes.slots ?? []) {
    uiPaths.add(slot.ui.replace(/\\/g, '/').replace(/^\.\//, ''));
    if (slot.module) uiPaths.add(slot.module.replace(/\\/g, '/').replace(/^\.\//, ''));
  }
  for (const rel of pack.files.keys()) {
    if (/^ui\//i.test(rel)) uiPaths.add(rel);
  }
  let maxAssetBytes = 0;
  let maxAssetPath: string | undefined;
  for (const rel of uiPaths) {
    const buf = pack.files.get(rel);
    if (buf && buf.length > maxAssetBytes) {
      maxAssetBytes = buf.length;
      maxAssetPath = rel;
    }
  }
  let assetWarning: string | undefined;
  if (maxAssetBytes > MAX_UI_ASSET_BYTES) {
    assetWarning = `UI 资源 ${maxAssetPath} 超过 ${Math.round(MAX_UI_ASSET_BYTES / (1024 * 1024))} MiB 上限`;
  } else if (maxAssetBytes > COMPAT_UI_ASSET_BYTES) {
    const mib = (maxAssetBytes / (1024 * 1024)).toFixed(2);
    assetWarning = `${maxAssetPath} 为 ${mib} MiB（超过 2 MiB 旧宿主兼容线；若接收方仍使用旧版 EXE 将无法启动）`;
  }
  return { maxAssetBytes, maxAssetPath, assetWarning };
}

function checkHostVersionRange(required: string | undefined, hostVersion: string): string | null {
  if (!required || !required.trim()) return null;
  const trimmed = required.trim();
  const validRange = semver.validRange(trimmed);
  if (!validRange) return `无效的宿主版本要求: ${trimmed}`;
  const validHost = semver.valid(hostVersion);
  if (!validHost) return null;
  if (!semver.satisfies(validHost, validRange, { includePrerelease: true })) {
    return `需要宿主版本 ${trimmed}，当前为 ${hostVersion}`;
  }
  return null;
}

function checkApiVersionRange(required: string | undefined): string | null {
  if (!required || !required.trim()) return null;
  const trimmed = required.trim();
  const validRange = semver.validRange(trimmed);
  if (!validRange) return `无效的插件 API 版本要求: ${trimmed}`;
  if (!semver.satisfies(PLUGIN_API_VERSION, validRange)) {
    return `需要 pluginApi ${trimmed}，当前宿主为 ${PLUGIN_API_VERSION}`;
  }
  return null;
}

function aggregateStatus(items: readonly InboxPluginCheckItem[]): InboxPackageStatus {
  if (items.length === 0) return 'invalid';
  if (items.some((i) => i.status === 'invalid')) return 'invalid';
  if (items.some((i) => i.status === 'incompatible')) return 'incompatible';
  if (items.some((i) => i.status === 'conflict')) return 'conflict';
  if (items.every((i) => i.status === 'up_to_date')) return 'up_to_date';
  return 'ready';
}

function summarizePackageReason(status: InboxPackageStatus, items: readonly InboxPluginCheckItem[], fallback?: string): string | undefined {
  if (fallback) return fallback;
  if (status === 'ready') return undefined;
  if (status === 'up_to_date') return '当前已安装相同内容';
  const bad = items.find((i) => i.status === status && i.reason);
  return bad?.reason;
}

function inspectUpdateDirectory(
  sourcePath: string,
  directory: string,
  format: InboxPackageFormat,
  sizeBytes: number,
  modifiedAt: number,
  ctx: InspectInboxContext,
): InboxPackageReport {
  const name = path.basename(sourcePath);
  const manifestPath = path.join(directory, 'harnessmate-update.json');
  const baseReport = (
    status: InboxPackageStatus,
    reason: string,
    version = '-',
  ): InboxPackageReport => ({
    sourcePath,
    directory,
    name,
    kind: 'update_bundle',
    format,
    status,
    version,
    digest: '',
    expected: null,
    reviewId: '@update',
    builtin: true,
    permissions: [],
    plugins: [],
    warnings: [],
    reason,
    sizeBytes,
    modifiedAt,
  });

  let rawBytes: Buffer;
  let manifest: UpdateManifestMeta;
  try {
    const lst = fs.lstatSync(manifestPath);
    if (!lst.isFile() || lst.size > 65_536) {
      return baseReport('invalid', 'harnessmate-update.json 无效或超过 64 KiB');
    }
    rawBytes = fs.readFileSync(manifestPath);
    manifest = JSON.parse(rawBytes.toString('utf8').replace(/^\uFEFF/, '')) as UpdateManifestMeta;
  } catch (err) {
    return baseReport('invalid', `无法解析更新清单: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (
    manifest.format !== 1 ||
    !Array.isArray(manifest.plugins) ||
    !manifest.plugins.length ||
    manifest.plugins.length > 100 ||
    typeof manifest.version !== 'string' ||
    !/^[-+0-9a-zA-Z._]{1,64}$/.test(manifest.version)
  ) {
    return baseReport('invalid', '不支持的 harnessmate-update.json 格式或版本号');
  }

  const digest = crypto.createHash('sha256').update(rawBytes).digest('hex');
  const warnings: string[] = [];
  const hostErr = checkHostVersionRange(manifest.targetHostVersion, ctx.hostVersion);
  const apiErr = checkApiVersionRange(manifest.pluginApiVersion);
  const items: InboxPluginCheckItem[] = [];
  const seenIds = new Set<string>();
  const readyForExpected: Array<[string, string]> = [];
  const permissionSet = new Set<string>();
  let totalFilesBytes = 0;

  if (!ctx.bundledPluginsDir) {
    return baseReport('incompatible', '当前环境没有随包内置插件目录，无法应用批量更新', manifest.version);
  }
  if (ctx.safeMode) {
    warnings.push('当前处于安全模式，退出安全模式后才能应用更新');
  }

  for (const entry of manifest.plugins) {
    const id = entry?.id;
    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9._-]{1,63}$/.test(id) || seenIds.has(id)) {
      items.push({
        id: typeof id === 'string' ? id : '(无效ID)',
        kind: 'builtin_update',
        status: 'invalid',
        reason: '更新包含无效或重复插件 ID',
      });
      continue;
    }
    seenIds.add(id);

    const live = ctx.getLivePlugin(id);
    if (!live) {
      items.push({
        id,
        kind: 'builtin_update',
        status: 'incompatible',
        fromDigest: entry.from,
        toDigest: entry.to,
        reason: '不在当前组合中或未预装',
      });
      continue;
    }
    if (live.sourceKind !== 'bundled' || !live.digest) {
      items.push({
        id,
        name: live.name,
        kind: 'builtin_update',
        status: 'incompatible',
        fromVersion: live.version,
        fromDigest: entry.from,
        liveDigest: live.digest ?? null,
        toDigest: entry.to,
        reason: '当前实例不是内置随包插件',
      });
      continue;
    }

    const pluginDir = path.join(directory, id);
    let realPluginDir: string;
    try {
      realPluginDir = fs.realpathSync(pluginDir);
      if (realPluginDir !== pluginDir || !fs.statSync(realPluginDir).isDirectory()) {
        items.push({
          id,
          name: live.name,
          kind: 'builtin_update',
          status: 'invalid',
          reason: '插件子目录不存在或为符号链接',
        });
        continue;
      }
    } catch {
      items.push({
        id,
        name: live.name,
        kind: 'builtin_update',
        status: 'invalid',
        reason: `更新包缺少子目录 ${id}`,
      });
      continue;
    }

    let base: PluginPackage;
    let pack: PluginPackage;
    try {
      base = readPluginPackage(path.join(ctx.bundledPluginsDir, id));
    } catch (err) {
      items.push({
        id,
        name: live.name,
        kind: 'builtin_update',
        status: 'incompatible',
        reason: `无法读取随包基线: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }
    try {
      pack = readPluginPackage(realPluginDir);
    } catch (err) {
      items.push({
        id,
        name: live.name,
        kind: 'builtin_update',
        status: 'invalid',
        baseDigest: base.digest,
        liveDigest: live.digest,
        fromVersion: live.version,
        reason: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    for (const p of pack.manifest.permissions ?? []) permissionSet.add(p);
    for (const buf of pack.files.values()) totalFilesBytes += buf.length;
    const assetStats = computeUiAssetStats(pack);
    if (assetStats.assetWarning) warnings.push(`${id}: ${assetStats.assetWarning}`);

    const common: Omit<InboxPluginCheckItem, 'status' | 'reason'> = {
      id,
      name: pack.manifest.name,
      kind: 'builtin_update',
      fromVersion: live.version,
      toVersion: pack.manifest.version,
      fromDigest: entry.from,
      baseDigest: base.digest,
      liveDigest: live.digest,
      toDigest: pack.digest,
      executionMode: pack.manifest.executionMode,
      maxAssetBytes: assetStats.maxAssetBytes,
      maxAssetPath: assetStats.maxAssetPath,
      assetWarning: assetStats.assetWarning,
    };

    if (base.manifest.id !== id || pack.digest !== entry.to) {
      items.push({
        ...common,
        status: 'invalid',
        reason: `内容摘要与清单不符（预期 ${String(entry.to).slice(0, 12)}，实际 ${pack.digest.slice(0, 12)}）`,
      });
      continue;
    }

    if (pack.digest === live.digest) {
      items.push({ ...common, status: 'up_to_date', reason: '已与当前生效版本一致' });
      continue;
    }

    if (live.isDevWatcherActive || live.isWatchingWorkdir) {
      items.push({
        ...common,
        status: 'conflict',
        reason: '该插件正在监听本地工作目录，为保护本地修改已暂停更新',
      });
      continue;
    }

    if (hostErr) {
      items.push({ ...common, status: 'incompatible', reason: hostErr });
      continue;
    }
    if (apiErr) {
      items.push({ ...common, status: 'incompatible', reason: apiErr });
      continue;
    }

    const baseMatches = live.digest === entry.from || (Boolean(live.release) && entry.from === base.digest);
    if (!baseMatches) {
      items.push({
        ...common,
        status: 'incompatible',
        reason: `基线摘要不匹配（更新要求 ${String(entry.from).slice(0, 12)}，随包 ${base.digest.slice(0, 12)}，当前 ${live.digest.slice(0, 12)}）`,
      });
      continue;
    }

    try {
      validatePluginUpdateCompat(base, pack);
    } catch (err) {
      items.push({
        ...common,
        status: 'incompatible',
        reason: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    if (totalFilesBytes > MAX_BATCH_UPDATE_BYTES) {
      items.push({
        ...common,
        status: 'invalid',
        reason: '更新包总大小超过 192 MiB',
      });
      continue;
    }

    readyForExpected.push([id, live.digest]);
    items.push({ ...common, status: 'ready' });
  }

  let status = aggregateStatus(items);
  if (ctx.safeMode && status === 'ready') status = 'incompatible';
  const expected = readyForExpected.length > 0
    ? crypto.createHash('sha256').update(JSON.stringify(readyForExpected)).digest('hex')
    : null;

  return {
    sourcePath,
    directory,
    name,
    kind: 'update_bundle',
    format,
    status,
    version: manifest.version,
    notes: typeof manifest.notes === 'string' && manifest.notes.trim() ? manifest.notes.trim() : undefined,
    createdAt: manifest.createdAt,
    targetHostVersion: manifest.targetHostVersion,
    pluginApiVersion: manifest.pluginApiVersion,
    digest,
    expected,
    reviewId: '@update',
    builtin: true,
    permissions: [...permissionSet],
    plugins: items,
    warnings,
    reason: summarizePackageReason(
      status,
      items,
      ctx.safeMode ? '当前处于安全模式，退出安全模式后才能应用更新' : hostErr ?? apiErr ?? undefined,
    ),
    sizeBytes,
    modifiedAt,
  };
}

function inspectStandaloneDirectory(
  sourcePath: string,
  directory: string,
  format: InboxPackageFormat,
  sizeBytes: number,
  modifiedAt: number,
  ctx: InspectInboxContext,
): InboxPackageReport {
  const name = path.basename(sourcePath);
  let pack: PluginPackage;
  try {
    pack = readPluginPackage(directory);
  } catch (err) {
    return {
      sourcePath,
      directory,
      name,
      kind: 'standalone',
      format,
      status: 'invalid',
      version: '-',
      digest: '',
      expected: null,
      reviewId: name,
      builtin: false,
      permissions: [],
      plugins: [],
      warnings: [],
      reason: err instanceof Error ? err.message : String(err),
      sizeBytes,
      modifiedAt,
    };
  }

  const m = pack.manifest;
  const live = ctx.getLivePlugin(m.id);
  const assetStats = computeUiAssetStats(pack);
  const warnings: string[] = [];
  if (assetStats.assetWarning) warnings.push(`${m.id}: ${assetStats.assetWarning}`);

  let status: InboxPackageStatus = 'ready';
  let reason: string | undefined;
  let kind: InboxPluginCheckItem['kind'] = live?.builtin ? 'builtin_update' : 'standalone';
  let baseDigest: string | undefined;

  if (ctx.safeMode) {
    status = 'incompatible';
    reason = '当前处于安全模式，退出安全模式后才能安装或更新插件';
  } else if (live?.builtin) {
    kind = 'builtin_update';
    if (!ctx.bundledPluginsDir) {
      status = 'incompatible';
      reason = '当前环境没有随包内置插件目录';
    } else if (live.isDevWatcherActive || live.isWatchingWorkdir) {
      status = 'conflict';
      reason = '该内置插件正在监听本地工作目录，请先停止监听';
    } else if (live.digest === pack.digest) {
      status = 'up_to_date';
      reason = '已与当前生效版本一致';
    } else {
      try {
        const base = readPluginPackage(path.join(ctx.bundledPluginsDir, m.id));
        baseDigest = base.digest;
        validatePluginUpdateCompat(base, pack);
      } catch (err) {
        status = 'incompatible';
        reason = err instanceof Error ? err.message : String(err);
      }
    }
  } else {
    if (live?.isDevWatcherActive) {
      status = 'conflict';
      reason = '该插件正在开发监听模式中，请先取消关联';
    } else if (live?.digest === pack.digest) {
      status = 'up_to_date';
      reason = '已安装相同内容';
    } else {
      const apiErr = m.engines ? checkApiVersionRange(m.engines.pluginApi) : null;
      if (apiErr) {
        status = 'incompatible';
        reason = apiErr;
      } else if (ctx.validateStandalone) {
        try {
          ctx.validateStandalone(pack);
        } catch (err) {
          status = 'incompatible';
          reason = err instanceof Error ? err.message : String(err);
        }
      }
    }
  }

  const item: InboxPluginCheckItem = {
    id: m.id,
    name: m.name,
    kind,
    status,
    fromVersion: live?.version,
    toVersion: m.version,
    baseDigest,
    liveDigest: live?.digest ?? null,
    toDigest: pack.digest,
    executionMode: m.executionMode,
    maxAssetBytes: assetStats.maxAssetBytes,
    maxAssetPath: assetStats.maxAssetPath,
    assetWarning: assetStats.assetWarning,
    reason,
  };

  return {
    sourcePath,
    directory,
    name: m.name || name,
    kind: live?.builtin ? 'update_bundle' : 'standalone',
    format,
    status,
    version: m.version,
    digest: pack.digest,
    expected: live?.digest ?? null,
    reviewId: m.id,
    builtin: Boolean(live?.builtin),
    executionMode: m.executionMode,
    permissions: [...(m.permissions ?? [])],
    plugins: [item],
    warnings,
    reason,
    sizeBytes,
    modifiedAt,
  };
}

function measureDirSize(dir: string): number {
  let total = 0;
  let count = 0;
  const walk = (cur: string, depth: number) => {
    if (depth > 16 || count > 8192) return;
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      count += 1;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) walk(full, depth + 1);
      else if (ent.isFile()) total += fs.statSync(full).size;
    }
  };
  try { walk(dir, 0); } catch { /* ignore */ }
  return total;
}

export function inspectPluginInbox(ctx: InspectInboxContext): PluginInboxScanResult {
  const packages: InboxPackageReport[] = [];
  const cacheRoot = path.join(ctx.inboxDir, '.cache');
  const jobByKey = new Map<string, DesktopImportJobSnapshot>();
  for (const job of ctx.jobs ?? []) {
    jobByKey.set(job.key, job);
  }

  let entries: fs.Dirent[] = [];
  try {
    if (fs.existsSync(ctx.inboxDir)) {
      entries = fs.readdirSync(ctx.inboxDir, { withFileTypes: true });
    }
  } catch {
    entries = [];
  }

  for (const entry of entries) {
    if (isIgnoredEntry(entry.name)) continue;
    const sourcePath = path.join(ctx.inboxDir, entry.name);
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(sourcePath);
    } catch {
      continue;
    }

    // Never follow symlinks / junctions placed inside the inbox root.
    if (lst.isSymbolicLink()) {
      packages.push({
        sourcePath,
        directory: sourcePath,
        name: entry.name,
        kind: 'update_bundle',
        format: entry.name.toLowerCase().endsWith('.zip') ? 'zip' : 'dir',
        status: 'invalid',
        version: '-',
        digest: '',
        expected: null,
        reviewId: entry.name,
        builtin: false,
        permissions: [],
        plugins: [],
        warnings: [],
        reason: '收件箱不支持符号链接或目录联接',
        sizeBytes: 0,
        modifiedAt: lst.mtimeMs,
      });
      continue;
    }

    let report: InboxPackageReport | null = null;
    if (lst.isFile() && entry.name.toLowerCase().endsWith('.zip')) {
      try {
        const extracted = extractSafeZipToCache(sourcePath, cacheRoot);
        const hasUpdate = fs.existsSync(path.join(extracted.dir, 'harnessmate-update.json'));
        const hasPlugin = fs.existsSync(path.join(extracted.dir, 'harnessmate-plugin.json'));
        if (hasUpdate) {
          report = inspectUpdateDirectory(sourcePath, extracted.dir, 'zip', lst.size, lst.mtimeMs, ctx);
        } else if (hasPlugin) {
          report = inspectStandaloneDirectory(sourcePath, extracted.dir, 'zip', lst.size, lst.mtimeMs, ctx);
        } else {
          report = {
            sourcePath,
            directory: extracted.dir,
            name: entry.name,
            kind: 'update_bundle',
            format: 'zip',
            status: 'invalid',
            version: '-',
            digest: extracted.sha256,
            expected: null,
            reviewId: entry.name,
            builtin: false,
            permissions: [],
            plugins: [],
            warnings: [],
            reason: 'ZIP 内缺少 harnessmate-update.json 或 harnessmate-plugin.json',
            sizeBytes: lst.size,
            modifiedAt: lst.mtimeMs,
          };
        }
      } catch (err) {
        report = {
          sourcePath,
          directory: sourcePath,
          name: entry.name,
          kind: 'update_bundle',
          format: 'zip',
          status: 'invalid',
          version: '-',
          digest: '',
          expected: null,
          reviewId: entry.name,
          builtin: false,
          permissions: [],
          plugins: [],
          warnings: [],
          reason: err instanceof Error ? err.message : String(err),
          sizeBytes: lst.size,
          modifiedAt: lst.mtimeMs,
        };
      }
    } else if (lst.isDirectory()) {
      const hasUpdate = fs.existsSync(path.join(sourcePath, 'harnessmate-update.json'));
      const hasPlugin = fs.existsSync(path.join(sourcePath, 'harnessmate-plugin.json'));
      if (!hasUpdate && !hasPlugin) continue;
      const sizeBytes = measureDirSize(sourcePath);
      report = hasUpdate
        ? inspectUpdateDirectory(sourcePath, sourcePath, 'dir', sizeBytes, lst.mtimeMs, ctx)
        : inspectStandaloneDirectory(sourcePath, sourcePath, 'dir', sizeBytes, lst.mtimeMs, ctx);
    }

    if (report) {
      const job = jobByKey.get(sourcePath);
      if (job) report.job = job;
      packages.push(report);
    }
  }

  const order: Record<InboxPackageStatus, number> = {
    ready: 0,
    conflict: 1,
    incompatible: 2,
    invalid: 3,
    up_to_date: 4,
  };
  packages.sort((a, b) => {
    const diff = order[a.status] - order[b.status];
    return diff !== 0 ? diff : b.modifiedAt - a.modifiedAt;
  });

  return {
    hostBaseline: {
      hostVersion: ctx.hostVersion,
      pluginApiVersion: PLUGIN_API_VERSION,
      maxUiAssetBytes: MAX_UI_ASSET_BYTES,
      compatUiAssetBytes: COMPAT_UI_ASSET_BYTES,
      safeMode: ctx.safeMode,
      inboxDir: ctx.inboxDir,
      defaultInboxDir: ctx.defaultInboxDir,
      isCustomDir: ctx.isCustomDir,
    },
    packages,
    readyCount: packages.filter((p) => p.status === 'ready').length,
    scannedAt: Date.now(),
  };
}

export function archiveInboxEntry(sourcePath: string, inboxDir: string): string {
  const realInbox = fs.realpathSync(inboxDir);
  const resolved = path.resolve(sourcePath);
  if (path.dirname(resolved) !== realInbox && path.dirname(resolved) !== path.resolve(inboxDir)) {
    throw new Error('只能归档收件箱根目录内的更新包');
  }
  if (!fs.existsSync(resolved)) return resolved;
  const archiveDir = path.join(realInbox, '.installed');
  fs.mkdirSync(archiveDir, { recursive: true });
  const baseName = path.basename(resolved);
  const ext = path.extname(baseName);
  const stem = ext ? baseName.slice(0, -ext.length) : baseName;
  let dest = path.join(archiveDir, baseName);
  if (fs.existsSync(dest)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    dest = path.join(archiveDir, `${stem}-${stamp}${ext}`);
  }
  try {
    fs.renameSync(resolved, dest);
  } catch {
    fs.cpSync(resolved, dest, { recursive: true });
    fs.rmSync(resolved, { recursive: true, force: true });
  }
  return dest;
}

export class PluginInboxWatcher {
  readonly defaultDir: string;
  private readonly configFile: string;
  private currentDir: string;
  private watcher: fs.FSWatcher | null = null;
  private timer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(
    private readonly dataDir: string,
    private readonly bundledPluginsDir: string | undefined,
    private readonly onChanged: () => void,
  ) {
    this.defaultDir = path.join(dataDir, 'plugin-inbox');
    this.configFile = path.join(dataDir, INBOX_CONFIG_FILE);
    this.currentDir = this.loadConfiguredDir();
  }

  getDir(): string {
    return this.currentDir;
  }

  isCustomDir(): boolean {
    return path.resolve(this.currentDir).toLowerCase() !== path.resolve(this.defaultDir).toLowerCase();
  }

  ensureDir(): string {
    fs.mkdirSync(this.currentDir, { recursive: true });
    return fs.realpathSync(this.currentDir);
  }

  private validateInboxDir(rawDir: string): string {
    if (!rawDir || !path.isAbsolute(rawDir)) {
      throw new Error('收件箱路径必须是绝对路径');
    }
    fs.mkdirSync(rawDir, { recursive: true });
    const real = fs.realpathSync(rawDir);
    const updatesRoot = path.join(this.dataDir, 'plugin-updates');
    if (isWithin(updatesRoot, real) || isWithin(real, updatesRoot)) {
      throw new Error('收件箱不能位于 plugin-updates 目录内');
    }
    if (this.bundledPluginsDir) {
      const realBundled = fs.existsSync(this.bundledPluginsDir) ? fs.realpathSync(this.bundledPluginsDir) : path.resolve(this.bundledPluginsDir);
      if (isWithin(realBundled, real) || isWithin(real, realBundled)) {
        throw new Error('收件箱不能位于随包内置插件目录内');
      }
    }
    return real;
  }

  private loadConfiguredDir(): string {
    try {
      if (fs.existsSync(this.configFile)) {
        const parsed = JSON.parse(fs.readFileSync(this.configFile, 'utf8')) as { inboxDir?: unknown };
        if (typeof parsed?.inboxDir === 'string' && parsed.inboxDir.trim()) {
          return this.validateInboxDir(parsed.inboxDir.trim());
        }
      }
    } catch {
      // Fall back to default inbox if custom config is invalid or unreachable.
    }
    return this.defaultDir;
  }

  setDir(nextDir: string | null): string {
    if (!nextDir || !nextDir.trim()) {
      this.currentDir = this.defaultDir;
      fs.rmSync(this.configFile, { force: true });
    } else {
      const validated = this.validateInboxDir(nextDir.trim());
      this.currentDir = validated;
      fs.mkdirSync(path.dirname(this.configFile), { recursive: true });
      fs.writeFileSync(this.configFile, JSON.stringify({ inboxDir: validated }, null, 2));
    }
    this.restartWatch();
    this.onChanged();
    return this.currentDir;
  }

  start(): void {
    if (this.closed) return;
    try {
      this.ensureDir();
      this.restartWatch();
    } catch {
      // Inbox watch is best-effort; manual scan still works.
    }
  }

  private restartWatch(): void {
    this.watcher?.close();
    this.watcher = null;
    if (this.closed) return;
    try {
      this.watcher = fs.watch(this.currentDir, { persistent: false }, (_event, filename) => {
        if (filename && isIgnoredEntry(filename.toString())) return;
        if (this.timer) clearTimeout(this.timer);
        this.timer = setTimeout(() => {
          this.timer = null;
          if (!this.closed) this.onChanged();
        }, 500);
        this.timer.unref();
      });
      this.watcher.on('error', () => {
        this.watcher?.close();
        this.watcher = null;
      });
    } catch {
      this.watcher = null;
    }
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.watcher?.close();
    this.watcher = null;
  }
}
