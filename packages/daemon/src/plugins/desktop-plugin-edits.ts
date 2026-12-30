import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import semver from 'semver';
import { PLUGIN_API_VERSION } from '@harnessmate/plugin-api';
import { PluginDevWatcher, type DevPluginLink, type DevPluginRevision } from './plugin-dev-mode.js';
import { MANIFEST_FILE, readPluginPackage, revisionDirectory, writeRevision, type PluginPackage } from './plugin-package.js';

export interface DesktopEditRequest {
  action: 'status' | 'preview' | 'copy' | 'install' | 'watch' | 'refresh' | 'detach' | 'rollback' | 'reset';
  id: string;
  directory?: string;
  digest?: string;
  expected?: string;
}

export interface BundledRevision {
  dir: string;
  pack: PluginPackage;
}

export type UpdateItem = {id:string; base:PluginPackage; pack:PluginPackage; expected:string};

export interface UpdateManifestMeta {
  format: 1;
  version: string;
  plugins: Array<{ id: string; from: string; to: string }>;
  targetHostVersion?: string;
  pluginApiVersion?: string;
  notes?: string;
  createdAt?: string | number;
}

export function readPluginUpdate(directory:string, baseDir:string, live:(id:string)=>{digest:string;release?:string}|undefined) {
  const file=path.join(directory,'harnessmate-update.json');
  if(fs.lstatSync(file).size>65536||!fs.lstatSync(file).isFile())throw Error('无效的更新清单');
  const bytes=fs.readFileSync(file);
  const manifest=JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,'')) as UpdateManifestMeta;
  if(manifest.format!==1||!Array.isArray(manifest.plugins)||!manifest.plugins.length||manifest.plugins.length>100||
      typeof manifest.version!=='string'||!/^[-+0-9a-zA-Z._]{1,64}$/.test(manifest.version))throw Error('不支持的更新清单');
  const items:UpdateItem[]=[];
  let size=0;
  for(const entry of manifest.plugins){
    const id=entry.id;
    if(typeof id!=='string'||!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(id)||items.some(item=>item.id===id))throw Error('更新包含无效或重复插件');
    const current=live(id);
    if(!current)throw Error(id+' 不在当前组合中');
    const expected=current.digest;
    const dir=path.join(directory,id);
    if(fs.realpathSync(dir)!==dir)throw Error('更新目录不能使用链接');
    const base=readPluginPackage(path.join(baseDir,id));
    if(expected!==entry.from&&!(current.release&&entry.from===base.digest))throw Error(id+' 当前版本与更新基线不一致，未应用更新');
    const pack=readPluginPackage(dir);
    if(base.manifest.id!==id||pack.digest!==entry.to)throw Error(id+' 更新内容与清单不符');
    if(pack.digest===expected)continue;
    validatePluginUpdateCompat(base,pack);
    for(const bytes of pack.files.values())size+=bytes.length;
    if(size>192*1024*1024)throw Error('更新包超过 192 MiB');
    items.push({id,base,pack,expected});
  }
  const digest=createHash('sha256').update(bytes).digest('hex');
  if(!items.length)throw Error('当前已是该版本');
  const expected=createHash('sha256').update(JSON.stringify(items.map(i=>[i.id,i.expected]))).digest('hex');
  return {items,review:{id:'@update',builtin:true,directory,version:manifest.version,digest,expected,
    plugins:items.map(({id,pack})=>id+' · '+pack.manifest.version),
    permissions:[...new Set(items.flatMap(({pack})=>pack.manifest.permissions??[]))]}};
}

export function validatePluginUpdateCompat(base: PluginPackage, pack: PluginPackage) {
  const m = pack.manifest;
  if (m.id !== base.manifest.id || m.executionMode !== base.manifest.executionMode ||
      m.apiVersion !== base.manifest.apiVersion || Boolean(m.main) !== Boolean(base.manifest.main)) {
    throw new Error('插件 ID、执行模式、入口类型和 API 版本须与内置版一致');
  }
  if (m.engines && !semver.satisfies(PLUGIN_API_VERSION, m.engines.pluginApi)) {
    throw new Error('当前宿主不支持该插件的 API 版本');
  }
}

function validate(base: PluginPackage, pack: PluginPackage) {
  validatePluginUpdateCompat(base, pack);
}

/** Create a new directory, never merge into or overwrite an existing project. */
export function exportPluginFiles(parent: string, id: string, files: Map<string, Buffer>) {
  const target = fs.mkdtempSync(path.join(fs.realpathSync(parent), id + '-'));
  for (const [name, bytes] of files) {
    const file = path.join(target, name);
    if (!file.startsWith(target + path.sep)) throw new Error('无效的插件文件路径');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes, { flag: 'wx' });
  }
  return target;
}

export function createPagePlugin(parent: string) {
  const id = 'user.page-' + randomUUID().slice(0, 10);
  const manifest = {
    id, name: '我的工具', description: '修改 ui/index.html 后保存即可更新', version: '1.0.0',
    category: 'tool', apiVersion: 4, engines: { pluginApi: '^4.0' }, permissions: [],
    contributes: { slots: [{ slot: 'workspace.pages', id: 'home', key: 'sidebar', title: '我的工具', ui: 'ui/index.html' }] },
  };
  const html = [
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>我的工具</title>',
    '<style>body{font:16px system-ui;color-scheme:light dark;margin:32px}textarea{width:95%;padding:12px;font:inherit}</style>',
    '<h1>字数统计</h1><textarea rows="8" placeholder="输入一段文字"></textarea><p>共 <output>0</output> 个字符</p>',
    '<small>可以直接编辑本目录的 ui/index.html。修改清单中的 title 和 key 可更改入口名称和位置。</small>',
    '<script>const box=document.querySelector("textarea");box.oninput=()=>document.querySelector("output").value=Array.from(box.value).length;</script></html>',
  ].join('\n');
  const directory = exportPluginFiles(parent, id, new Map([
    [MANIFEST_FILE, Buffer.from(JSON.stringify(manifest, null, 2))],
    ['ui/index.html', Buffer.from(html)],
  ]));
  return { id, directory };
}

/** Separate from installed plugins and public DevMode links. Only native IPC can
 * approve an override. A saved snapshot is scoped to one exact shipping base. */
export class DesktopPluginEdits {
  private readonly root: string;
  private readonly links: PluginDevWatcher;
  private readonly errors = new Map<string, string>();
  private readonly pending = new Map<string, NodeJS.Timeout>();
  private closed = false;

  constructor(dataDir: string, private readonly update: (id: string) => Promise<void>) {
    this.root = path.join(dataDir, 'plugin-updates');
    this.links = new PluginDevWatcher(this.root, id => this.schedule(id, 100));
  }

  schedule(id: string, delay: number) {
    if (this.closed) return;
    clearTimeout(this.pending.get(id));
    const timer = setTimeout(() => {
      this.pending.delete(id);
      if (!this.links.get(id)?.dirPath) return;
      void this.update(id).catch(error => this.fail(id, error));
    }, delay);
    timer.unref();
    this.pending.set(id, timer);
  }

  private folder(id: string) {
    if (!/^[a-z0-9][a-z0-9._-]{0,95}$/.test(id)) throw new Error('无效插件 ID');
    const folder = path.join(this.root, id);
    for (const dir of [this.root, folder]) {
      if (fs.existsSync(dir) && fs.realpathSync(dir) !== dir) throw new Error('更新目录不能是链接');
    }
    return folder;
  }

  fail(id: string, error: unknown) {
    this.errors.set(id, error instanceof Error ? error.message : String(error));
  }

  status(id: string, digest?: string) {
    const link = this.links.get(id);
    return {
      customized: !!link, active: !!link && digest === link.current?.digest, digest,
      release: link?.releaseVersion,
      canRollback: Boolean(link?.previous || link?.current),
      hasPreviousRevision: Boolean(link?.previous),
      directory: link?.dirPath || undefined,
      watching: this.links.isWatching(id), error: this.errors.get(id),
    };
  }

  listCustomized(getDigest: (id: string) => string | undefined) {
    return this.links.list()
      .map((link) => ({
        id: link.id,
        ...this.status(link.id, getDigest(link.id)),
      }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  async recoverBatch(
    action: 'rollback-all' | 'reset-all',
    getBase: (id: string) => BundledRevision | undefined,
    apply: (targets: Map<string, BundledRevision>, commit: () => void) => Promise<void>,
  ) {
    const currentLinks = this.links.list();
    if (!currentLinks.length) return { count: 0, ids: [] as string[] };
    const targets = new Map<string, BundledRevision>();
    const updates: DevPluginLink[] = [];
    const removals: string[] = [];
    for (const link of currentLinks) {
      const base = getBase(link.id);
      if (!base) continue;
      const compatible = link.baseDigest === base.pack.digest && link.trustedLocal ? link : undefined;
      if (action === 'rollback-all' && compatible?.previous) {
        const next: DevPluginLink = {
          ...compatible,
          current: compatible.previous,
          previous: compatible.current,
          dirPath: '',
          releaseVersion: undefined,
        };
        try {
          targets.set(link.id, this.read(base.pack, next.current!));
          updates.push(next);
          continue;
        } catch {
          // If the saved previous snapshot is unreadable or corrupted, fall back cleanly to shipped base.
        }
      }
      targets.set(link.id, base);
      removals.push(link.id);
    }
    if (!targets.size) return { count: 0, ids: [] as string[] };
    await apply(targets, () => this.links.commitBatch(updates, removals));
    for (const id of targets.keys()) this.errors.delete(id);
    return { count: targets.size, ids: [...targets.keys()].sort() };
  }

  watch(active: Set<string>) {
    this.links.startAllWatchers(link => active.has(link.id));
  }

  private read(base: PluginPackage, saved: DevPluginRevision): BundledRevision {
    const dir = revisionDirectory(this.folder(base.manifest.id), saved.revision);
    const pack = readPluginPackage(dir);
    if (pack.digest !== saved.digest) throw new Error('保存的自定义插件内容已变化');
    validate(base, pack);
    return { dir, pack };
  }

  restore(base: PluginPackage) {
    const id = base.manifest.id;
    const link = this.links.get(id);
    if (!link) return;
    if (link.baseDigest !== base.digest || !link.current || !link.trustedLocal) {
      throw new Error('内置版本或信任记录已变化，已使用原版。请重新检查并导入副本。');
    }
    return this.read(base, link.current);
  }

  async installBatch(items:UpdateItem[],releaseVersion:string,apply:(targets:Map<string,BundledRevision>,commit:()=>void)=>Promise<void>){
    const targets=new Map<string,BundledRevision>();
    const snapshots:DevPluginLink[]=[];
    const expired=new Map<string,string>();
    try {
      for(const {id,base,pack,expected} of items){
        const old=this.links.get(id);
        if(old&&(old.dirPath||old.current?.digest!==expected||old.baseDigest!==base.digest||!old.trustedLocal)){
          throw Error(id+' 已关联工作目录或存在冲突，请先检查本地修改');
        }
        const current={revision:writeRevision(this.folder(id),pack.files),digest:pack.digest};
        snapshots.push({id,dirPath:'',linkedAt:Date.now(),trustedLocal:true,baseDigest:base.digest,releaseVersion,
          current,previous:old?.current});
        targets.set(id,this.read(base,current));
        if(old?.previous)expired.set(id,old.previous.revision);
      }
      await apply(targets,()=>this.links.commitSnapshots(snapshots));
    } catch(error) {
      for(const link of snapshots)this.discard(link.id,link.current!.revision);
      throw error;
    }
    for(const {id} of items)this.errors.delete(id);
    for(const [id,revision] of expired)this.discard(id,revision);
  }

  async change(req: DesktopEditRequest, base: BundledRevision, live: { dir: string; digest: string },
      apply: (target: BundledRevision, commit: () => void) => Promise<void>) {
    const { id, action } = req;
    const link = this.links.get(id);
    if (req.expected !== undefined && req.expected !== live.digest) throw new Error('当前插件已更新，请重新确认');
    if (action === 'copy') {
      const pack = readPluginPackage(live.dir);
      if (pack.digest !== live.digest) throw new Error('插件内容已变化，请重载后再导出');
      return { directory: exportPluginFiles(req.directory!, id, pack.files) };
    }
    if (action === 'reset') {
      await apply(base, () => { this.links.unlink(id); });
      this.errors.delete(id);
      return this.status(id, base.pack.digest);
    }
    if (action === 'detach') {
      if (!link) throw new Error('没有已关联的目录');
      this.links.set({ ...link, dirPath: '' });
      return this.status(id, live.digest);
    }
    const compatible = link?.baseDigest === base.pack.digest && link?.trustedLocal ? link : undefined;
    let next: DevPluginLink;
    let fresh: string | undefined;
    if (action === 'rollback') {
      if (!link) throw new Error('当前已是随包原版，没有可回退的修订');
      if (compatible?.previous) {
        try {
          const prevTarget = this.read(base.pack, compatible.previous);
          next = { ...compatible, current: compatible.previous, previous: compatible.current, dirPath: '', releaseVersion: undefined };
          await apply(prevTarget, () => this.links.set(next));
          this.errors.delete(id);
          return this.status(id, next.current?.digest);
        } catch (err) {
          // If the previous snapshot is corrupted or incompatible, fall through to restoring shipped base.
          if (err instanceof Error && /活动轮次|未就绪/.test(err.message)) throw err;
        }
      }
      // First update after fresh install (no previous snapshot) or incompatible snapshot: restore shipped base cleanly.
      await apply(base, () => { this.links.unlink(id); });
      this.errors.delete(id);
      return this.status(id, base.pack.digest);
    } else {
      const input = action === 'refresh' ? compatible?.dirPath : req.directory;
      if (!input || !path.isAbsolute(input) || fs.realpathSync(input) !== input) throw new Error('请选择未重定向的本地插件目录');
      const within = (parent: string, child: string) => {
        const rel = path.relative(parent, child);
        return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
      };
      if (within(this.root, input) || within(input, this.root)) throw new Error('请选择更新缓存之外的工作目录');
      const pack = readPluginPackage(input);
      validate(base.pack, pack);
      if (action === 'preview') return {
        id, version: pack.manifest.version, permissions: pack.manifest.permissions ?? [],
        digest: pack.digest, expected: live.digest, directory: input,
      };
      if (action !== 'refresh' && (pack.digest !== req.digest || !req.expected)) throw new Error('待安装的内容已变化，请重新确认');
      if (action === 'refresh' && pack.digest === live.digest) {
        this.errors.delete(id);
        return this.status(id, live.digest);
      }
      const reuse = compatible?.current?.digest === pack.digest && live.digest === pack.digest;
      if (!reuse) fresh = writeRevision(this.folder(id), pack.files);
      next = { id, dirPath: action === 'install' ? '' : input, linkedAt: Date.now(),
        baseDigest: base.pack.digest, trustedLocal: true,
        current: fresh ? { revision: fresh, digest: pack.digest } : compatible!.current,
        previous: reuse ? compatible?.previous : compatible?.current?.digest === live.digest ? compatible.current : undefined };
    }
    try {
      const saved = this.read(base.pack, next.current!);
      await apply(saved, () => this.links.set(next));
      this.errors.delete(id);
    } catch (error) {
      if (fresh) this.discard(id, fresh);
      throw error;
    }
    if (fresh && compatible?.previous) this.discard(id, compatible.previous.revision);
    return this.status(id, next.current?.digest);
  }

  private discard(id: string, revision: string) {
    try { fs.rmSync(revisionDirectory(this.folder(id), revision), { recursive: true, force: true }); }
    catch { /* An unloaded module may still hold a file handle. */ }
  }

  close() {
    this.closed = true;
    for (const timer of this.pending.values()) clearTimeout(timer);
    this.links.close();
  }
}
