import fs from 'node:fs';
import path from 'node:path';
import type { HarnessInfo, InstalledPluginInfo, Workspace } from '@harnessmate/protocol';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeskApp, PageId } from '../src/plugins/v10-html-native/desk-types';
import { defaultV10Preferences, readV10Preferences, saveV10Preferences } from '../src/plugins/v10-html-native/tools-preferences';
import { PairingQrCard, ToolsPages } from '../src/plugins/v10-html-native/ToolsPages';
import { Dashboard } from '../src/plugins/v10-html-native/Dashboard';
import { findEntries } from '../src/plugins/v10-html-native/QuickFind';

const workspace = {id:'qa-root',name:'真项目',rootPath:'/isolated/qa',gitBranch:'review'} as Workspace;
const harness = {
  id:'qa-engine',kind:'codex',health:'ready',displayName:'本机测试引擎',defaultModelId:'actual-native',
  models:[{id:'actual-native',displayName:'真实模型目录'}],
} as HarnessInfo;
const plugin = {
  id:'qa.plugin',instanceId:'qa.instance',name:'注册插件',description:'声明示例',version:'1.0.0',
  permissions:['storage:plugin'], enabled:true,
} as InstalledPluginInfo;

const noop=()=>{};
function render(page:PageId,id?:string,tab?:string) {
  const app={
    route:{page,id,tab}, workspace, workspaces:[workspace], sessions:[], harnesses:[harness], plugins:[plugin],
    connected:true,tone:'light',reducedMotion:false,go:noop,openSession:noop,refresh:async()=>{}, setTone:noop,
    api:{get:vi.fn(),request:vi.fn(),invoke:vi.fn()},notify:noop,
  } as unknown as DeskApp;
  return renderToStaticMarkup(<ToolsPages app={app}/>);
}
afterEach(()=>vi.unstubAllGlobals());

describe('clean-room approved V10 tool and configuration routes',()=>{
  it('renders actual connection engines and separate detail state on the approved structure',()=>{
    const index=render('connect');
    expect(index).toContain('class="tile-grid"');
    expect(index).toContain('真实模型目录');
    expect(index).toContain('移动配对');
    expect(index).not.toContain('模拟环境');
    const detail=render('engine-detail','qa-engine');
    expect(detail).toContain('data-view="engine-detail"');
    expect(detail).toContain('检测引擎');
  });
  it('renders plugin and project facts honestly without opening any old UI',()=>{
    const detail=render('plugin-detail','qa.instance');
    expect(detail).toContain('storage:plugin');
    expect(detail).toContain('实际授权');
    expect(detail).not.toContain('iframe');
    const project=render('project-detail','qa-root');
    expect(project).toContain('/isolated/qa');
    expect(project).toContain('不会移动文件');
    expect(project).toMatch(/readonly/i);
  });
  it('uses actual standalone message and preference structures',()=>{
    expect(render('tool-detail','messages')).toContain('MESSAGE PROOF');
    expect(render('settings')).toContain('Enter 发送');
    expect(render('settings')).not.toContain('停止演示服务');
  });
  it('validates persists and safely falls back on local preferences',()=>{
    const records=new Map<string,string>();
    vi.stubGlobal('localStorage',{
      getItem:(key:string)=>records.get(key)??null,
      setItem:(key:string,value:string)=>records.set(key,value),
    });
    vi.stubGlobal('window',{dispatchEvent:vi.fn()});
    expect(readV10Preferences()).toEqual(defaultV10Preferences);
    expect(saveV10Preferences({...defaultV10Preferences,defaultEngine:'qa-engine',compact:true})).toBe(true);
    expect(readV10Preferences().defaultEngine).toBe('qa-engine');
    const key=[...records.keys()][0];
    if(!key)throw new Error('preference was not persisted');
    records.set(key,JSON.stringify({compact:'yes',enterSend:false,showBranch:null}));
    expect(readV10Preferences()).toEqual({...defaultV10Preferences,enterSend:false});
  });

  it('isolates QRCodeSVG from global V10 svg stroke rules and exposes copy link action',()=>{
    const uri='harnessmate://pair?v=2&c=545173&u=https%3A%2F%2F192.168.48.212%3A8443&f='+'a'.repeat(64)+'&h=HM';
    const html=renderToStaticMarkup(<PairingQrCard qr={uri} onCopy={noop}/>);
    expect(html).toContain('class="v10-qr-frame"');
    expect(html).toContain('stroke:none;stroke-width:0');
    expect(html).toContain('fill="#FFFFFF"');
    expect(html).toContain('fill="#000000"');
    expect(html).toContain('复制配对链接');

    const deskCss=fs.readFileSync(
      path.resolve(process.cwd(),'src/plugins/v10-html-native/desk.css'),
      'utf8',
    );
    expect(deskCss).toMatch(/\.v10-root\s+\.v10-qr-frame\s+svg\s*\{[^}]*stroke:\s*none;[^}]*stroke-width:\s*0;/s);
    expect(deskCss).toMatch(/\.v10-root\s+\.v10-qr-frame\s+svg\s+path\s*\{[^}]*stroke:\s*none;[^}]*stroke-width:\s*0;/s);
    expect(deskCss).not.toMatch(/\.v10-qr-frame[^{]*\{[^}]*fill:\s*revert/s);
  });

  it('exposes direct feature entries by function in Tools, Dashboard, and QuickFind',()=>{
    const toolsHtml=render('tools');
    for(const label of ['会话与代码工具','浏览器与观察','引擎工作台与连接','诊断与扩展','账号与用量','Git 工作树','历史会话导入','AGY 工作台','Codex 工作台','MCP 服务','移动配对','AI 插件工坊','插件中心']){
      expect(toolsHtml).toContain(label);
    }
    const app={
      route:{page:'home' as PageId}, workspace, workspaces:[workspace], sessions:[], harnesses:[harness],
      plugins:[{...plugin,id:'hm.plugin.codex-workbench',instanceId:'hm.plugin.codex-workbench',name:'Codex 工作台'}],
      pinned:new Set<string>(), connected:true, tone:'light' as const, reducedMotion:false,
      go:vi.fn(), openSession:noop, refresh:async()=>{}, setTone:noop, chooseWorkspace:noop,
      openManagement:vi.fn(async()=>{}),
      api:{get:vi.fn(),request:vi.fn(),invoke:vi.fn()}, notify:noop,
    } as unknown as DeskApp;
    const homeHtml=renderToStaticMarkup(<Dashboard app={app} draftIds={new Set()} open={noop} onNew={noop}/>);
    for(const label of ['Git 工作树','账号与用量','AGY 工作台','桌面浏览器','MCP 服务','移动配对','插件管理']){
      expect(homeHtml).toContain(label);
    }
    const codexResults=findEntries(app,[['home','项目总览','stack']],'Codex 工作台');
    expect(codexResults.some((e)=>e.id==='codex-workbench')).toBe(true);
    const installResults=findEntries(app,[['home','项目总览','stack']],'安装与管理');
    expect(installResults.some((e)=>e.id==='plugin-center-install')).toBe(true);
  });
});
