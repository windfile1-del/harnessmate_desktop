import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface DevPluginLink {
  id: string;
  dirPath: string;
  linkedAt: number;
  trustedLocal?: boolean;
  desktopPeer?: boolean;
  baseDigest?: string;
  releaseVersion?: string;
  current?: DevPluginRevision;
  previous?: DevPluginRevision;
}

export interface DevPluginRevision {
  revision: string;
  digest: string;
}

function parseRevision(value: DevPluginRevision | undefined): DevPluginRevision | undefined {
  if (value && /^[a-f0-9-]{36}$/.test(value.revision) && /^[a-f0-9]{64}$/.test(value.digest)) {
    return { revision: value.revision, digest: value.digest };
  }
}

const IGNORED_SEGMENTS = new Set(['.git', 'node_modules', '.revisions', '.harnessmate-active.json']);
const WATCH_DEBOUNCE_MS = 180;

export class PluginDevWatcher {
  private readonly storePath: string;
  private links = new Map<string, DevPluginLink>();
  private watchers = new Map<string, fs.FSWatcher>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    dataDir: string,
    private readonly onPluginChanged: (pluginId: string, filename?: string) => void,
  ) {
    this.storePath = path.join(dataDir, 'dev-plugins.json');
    this.load();
  }

  private load(): void {
    if (!fs.existsSync(this.storePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.storePath, 'utf8')) as unknown;
      if (!Array.isArray(raw)) return;
      for (const item of raw) {
        if (
          item &&
          typeof item === 'object' &&
          typeof (item as DevPluginLink).id === 'string' &&
          typeof (item as DevPluginLink).dirPath === 'string'
        ) {
          const entry = item as DevPluginLink;
          this.links.set(entry.id, {
            id: entry.id,
            dirPath: entry.dirPath,
            linkedAt: typeof entry.linkedAt === 'number' ? entry.linkedAt : Date.now(),
            trustedLocal: entry.trustedLocal === true,
            desktopPeer: entry.trustedLocal === true && entry.desktopPeer === true,
            ...(typeof entry.baseDigest === 'string' ? { baseDigest: entry.baseDigest } : {}),
            ...(typeof entry.releaseVersion === 'string' ? { releaseVersion: entry.releaseVersion } : {}),
            current: parseRevision(entry.current),
            previous: parseRevision(entry.previous),
          });
        }
      }
    } catch {
      // Ignore corrupt dev-plugins file
    }
  }

  private save(links: Map<string, DevPluginLink>): void {
    fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
    const tmp = `${this.storePath}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify([...links.values()], null, 2), { flag: 'wx' });
      fs.renameSync(tmp, this.storePath);
      this.links = links;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  list(): DevPluginLink[] {
    return [...this.links.values()];
  }

  get(pluginId: string): DevPluginLink | undefined {
    return this.links.get(pluginId);
  }

  has(pluginId: string): boolean {
    return this.links.has(pluginId);
  }

  set(entry: DevPluginLink): void {
    const old = this.links.get(entry.id);
    this.save(new Map(this.links).set(entry.id, entry));
    if (old?.dirPath !== entry.dirPath || !this.isWatching(entry.id)) this.startWatching(entry);
  }

  commitSnapshots(entries: DevPluginLink[]): void {
    const next = new Map(this.links);
    for (const entry of entries) {
      if (entry.dirPath) throw new Error('批量版本不能包含监听目录');
      next.set(entry.id, entry);
    }
    this.save(next);
    for (const entry of entries) this.stopWatching(entry.id);
  }

  commitBatch(updates: readonly DevPluginLink[], removeIds: readonly string[]): void {
    const next = new Map(this.links);
    for (const id of removeIds) {
      next.delete(id);
    }
    for (const entry of updates) {
      next.set(entry.id, entry);
    }
    this.save(next);
    for (const id of removeIds) this.stopWatching(id);
    for (const entry of updates) {
      if (!entry.dirPath) this.stopWatching(entry.id);
    }
  }

  unlink(pluginId: string): boolean {
    const links = new Map(this.links);
    const existed = links.delete(pluginId);
    if (existed) this.save(links);
    this.stopWatching(pluginId);
    return existed;
  }

  startAllWatchers(enabled: (link: DevPluginLink) => boolean = () => true): void {
    for (const entry of this.links.values()) {
      if (enabled(entry)) this.startWatching(entry);
      else this.stopWatching(entry.id);
    }
  }

  isWatching(id: string): boolean { return this.watchers.has(id); }

  defer(id:string) {
    if (!this.links.has(id)) return;
    clearTimeout(this.timers.get(id));
    const timer=setTimeout(()=>{
      this.timers.delete(id);
      if (this.links.has(id)) this.onPluginChanged(id);
    },1000);
    timer.unref();
    this.timers.set(id,timer);
  }

  private startWatching(entry: DevPluginLink): void {
    this.stopWatching(entry.id);
    if (!entry.dirPath || !fs.existsSync(entry.dirPath)) return;
    try {
      const watcher = fs.watch(entry.dirPath, { recursive: true }, (_eventType, filename) => {
        const name = typeof filename === 'string' ? filename.replace(/\\/g, '/') : '';
        if (name && name.split('/').some((seg) => IGNORED_SEGMENTS.has(seg) || seg.endsWith('.tmp'))) {
          return;
        }
        const existingTimer = this.timers.get(entry.id);
        if (existingTimer) clearTimeout(existingTimer);
        const timer = setTimeout(() => {
          this.timers.delete(entry.id);
          this.onPluginChanged(entry.id, name || undefined);
        }, WATCH_DEBOUNCE_MS);
        this.timers.set(entry.id, timer);
      });
      watcher.on('error', () => {
        // Directory may have been removed; keep host stable
        if (this.watchers.get(entry.id) === watcher) this.stopWatching(entry.id);
      });
      this.watchers.set(entry.id, watcher);
    } catch {
      // Fallback: manual reload remains available if fs.watch is unavailable
    }
  }

  private stopWatching(pluginId: string): void {
    const timer = this.timers.get(pluginId);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(pluginId);
    }
    const watcher = this.watchers.get(pluginId);
    if (watcher) {
      try { watcher.close(); } catch { /* ignore */ }
      this.watchers.delete(pluginId);
    }
  }

  close(): void {
    for (const pluginId of [...this.watchers.keys()]) {
      this.stopWatching(pluginId);
    }
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}
