import type { HarnessInfo, InstalledPluginInfo, Workspace } from '@harnessmate/protocol';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeskApp, PageId } from '../src/plugins/v10-html-native/desk-types';
import { defaultV10Preferences, readV10Preferences, saveV10Preferences } from '../src/plugins/v10-html-native/tools-preferences';
import { ToolsPages } from '../src/plugins/v10-html-native/ToolsPages';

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
});
