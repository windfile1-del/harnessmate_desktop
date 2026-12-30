import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { HarnessRegistry } from '../src/harnesses/registry.js';
import { PluginManager } from '../src/plugins/plugin-manager.js';
import { createPagePlugin, type DesktopEditRequest } from '../src/plugins/desktop-plugin-edits.js';

const id = 'core.sample';
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

async function setup() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-desktop-edits-')));
  let base = path.join(dir, 'base', id);
  fs.mkdirSync(base, {recursive:true});
  const file = path.join(dir,'executed');
  fs.writeFileSync(path.join(base,'harnessmate-plugin.json'),JSON.stringify({
    id,name:'test',description:'test',version:'1.0.0',category:'workflow',
    main:'index.mjs',executionMode:'in-process',contributes:{},
  }));
  fs.writeFileSync(path.join(base,'index.mjs'),
    "import fs from 'node:fs';import {text} from './dep.mjs';export function apply(){if(text==='fail')throw Error('bad revision');fs.writeFileSync("+JSON.stringify(file)+",text)}");
  const write = (folder:string,text:string) => fs.writeFileSync(path.join(folder,'dep.mjs'),'export const text='+JSON.stringify(text));
  write(base,'base');
  let busy = false;
  const open = (safeMode=false) => new PluginManager(path.join(dir,'data/plugins'),new HarnessRegistry(),()=>[],{
    bundledPluginsDir:path.dirname(base), safeMode, isBusy:()=>busy,
  });
  let pm=open();
  cleanups.push(async()=>{await pm.close();fs.rmSync(dir,{recursive:true,force:true});});
  await pm.reloadAll();
  const edit = (action:DesktopEditRequest['action'], opts:Partial<DesktopEditRequest>={}) =>
    pm.desktopEdit({ action,id,...opts }) as Promise<Record<string,any>>;
  const copy=(await edit('copy',{directory:dir})).directory as string;
  return {
    get pm(){return pm;}, base,dir,copy,edit,
    async restart(safe=false){await pm.close();pm=open(safe);await pm.reloadAll();},
    write:(text:string)=>write(copy,text),
    shipped:(text:string)=>{
      // A new portable release unpacks to a new root, including its relative imports.
      const next=path.join(dir,'next-release',id);
      fs.cpSync(base,next,{recursive:true});
      base=next;
      write(base,text);
    },
    value:()=>fs.readFileSync(file,'utf8'), busy:(on:boolean)=>{busy=on;},
    preview:()=>edit('preview',{directory:copy}),
    async install(action:'install'|'watch'='install'){return edit(action,await edit('preview',{directory:copy}));},
  };
}

it('runs snapshots independent of the source folder across restarts, rollback, safe mode and restore', async()=>{
  const f=await setup();
  f.write('one');
  await f.install();
  f.write('two');
  await f.restart();
  expect(f.value()).toBe('one');
  await f.install();
  expect(f.value()).toBe('two');
  await f.edit('rollback');
  expect(f.value()).toBe('one');
  await f.restart(true);
  expect(f.value()).toBe('base');
  await expect(f.install()).rejects.toThrow('恢复模式');
  await f.restart();
  expect(f.value()).toBe('one');
  await f.edit('reset');
  await f.restart();
  expect(f.value()).toBe('base');
  expect(fs.existsSync(f.copy)).toBe(true);
});

it('defers watched saves while busy and preserves the accepted snapshot on a bad edit', async()=>{
  const f=await setup();
  await f.install('watch');
  expect((await f.edit('status')).watching).toBe(true);
  f.busy(true);
  f.write('new');
  await new Promise(resolve=>setTimeout(resolve,600));
  expect(f.value()).toBe('base');
  f.busy(false);
  await vi.waitFor(()=>expect(f.value()).toBe('new'),{timeout:6000});
  f.write('fail');
  await vi.waitFor(async()=>expect((await f.edit('status')).error).toBeTruthy(),{timeout:6000});
  expect(f.value()).toBe('new');
  await f.restart();
  expect(f.value()).toBe('new');
  expect((await f.edit('status')).watching).toBe(true);
  await f.edit('detach');
  f.write('unlinked');
  await new Promise(resolve=>setTimeout(resolve,600));
  expect(f.value()).toBe('new');
});

it('rejects changed bytes after review, mismatched identities, generic dev links, tampered snapshots and changed shipping bases',async()=>{
  const f=await setup();
  f.write('one');
  const preview=await f.preview();
  f.write('two');
  await expect(f.edit('install',preview)).rejects.toThrow('变化');
  await expect(f.pm.linkDevPlugin(f.copy)).rejects.toThrow('桌面插件详情');
  await f.install();
  const saved=f.pm.getInstancePackageRoot(id)!.packageRoot;
  fs.writeFileSync(path.join(saved,'dep.mjs'),"export const text='tampered'");
  await f.restart();
  expect(f.value()).toBe('base');
  expect((await f.edit('status')).error).toBeTruthy();
  f.write('three');
  await f.install();
  f.shipped('new-base');
  await f.restart();
  expect(f.value()).toBe('new-base');
  expect((await f.edit('status')).error).toMatch(/内置版本/);
  const manifest=path.join(f.copy,'harnessmate-plugin.json');
  fs.writeFileSync(manifest,JSON.stringify({...JSON.parse(fs.readFileSync(manifest,'utf8')),id:'core.other'}));
  await expect(f.preview()).rejects.toThrow('插件 ID');
});

it('creates a separately editable sandbox page with a direct sidebar entry',async()=>{
  const f=await setup();
  const page=createPagePlugin(f.dir);
  const plugins=await f.pm.linkDevPlugin(page.directory);
  expect(plugins.find(p=>p.id===page.id)).toMatchObject({builtin:false,devMode:true,enabled:true,
    contributes:{slots:[{slot:'workspace.pages',key:'sidebar'}]}});
  expect(fs.readFileSync(path.join(page.directory,'ui/index.html'),'utf8')).toContain('字数统计');
});

it('rolls back cleanly from the very first hot-update to shipped base, via both desktopEdit and rollbackPlugin, and supports batch recovery',async()=>{
  const f=await setup();
  // 1. First update (no previous revision): rollback must restore shipped base instead of throwing
  f.write('first-override');
  await f.install();
  expect(f.value()).toBe('first-override');
  expect((await f.edit('status')).canRollback).toBe(true);
  expect((await f.edit('status')).hasPreviousRevision).toBe(false);
  expect(f.pm.listCustomizedBundledPlugins().items).toHaveLength(1);
  await f.edit('rollback');
  expect(f.value()).toBe('base');
  expect((await f.edit('status')).customized).toBe(false);

  // 2. Two consecutive updates: HTTP/recovery rollbackPlugin rolls back 2->1 and batch reset-all restores base
  f.write('v1');
  await f.install();
  f.write('v2');
  await f.install();
  expect(f.value()).toBe('v2');
  await f.pm.rollbackPlugin(id);
  expect(f.value()).toBe('v1');
  const batchRes = await f.pm.desktopRecoveryBatch('reset-all');
  expect(batchRes).toEqual({ count: 1, ids: [id] });
  expect(f.value()).toBe('base');
  expect(f.pm.listCustomizedBundledPlugins().items).toHaveLength(0);
});
