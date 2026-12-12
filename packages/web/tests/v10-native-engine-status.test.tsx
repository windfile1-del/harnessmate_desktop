import type { HarnessInfo } from '@harnessmate/protocol';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { DeskApp } from '../src/plugins/v10-html-native/desk-types';
import { probeCatalogMatches, ToolsPages } from '../src/plugins/v10-html-native/ToolsPages';

const fixture={id:'agy-fixture',kind:'agy',displayName:'Antigravity Fixture',version:'local-v1',binaryPath:'/isolated/qa/cli',
  health:'ready',healthMessage:'local pass',models:[{id:'a',displayName:'Fixture Model'}],defaultModelId:'a'} as HarnessInfo;
function engine(harness:HarnessInfo,connected=true){
  return renderToStaticMarkup(<ToolsPages app={{route:{page:'engine-detail',id:harness.id},harnesses:[harness],sessions:[],plugins:[],connected} as unknown as DeskApp}/>);
}
describe('V10 native engine state',()=>{
  it('keeps the explicit probe distinct from stale or different engine catalog',()=>{
    const force={...fixture,health:'degraded' as const,healthMessage:'new result'};
    expect(probeCatalogMatches(force,fixture)).toBe(false);
    expect(probeCatalogMatches(force,{...force,id:'other'})).toBe(false);
    expect(probeCatalogMatches(force,{...force,models:[]})).toBe(false);
    expect(probeCatalogMatches(force,{...force,models:[...force.models]})).toBe(true);
  });
  it('distinguishes no install and missing authentication without offering an automatic install or storing credentials',()=>{
    const missing=engine({...fixture,binaryPath:null,health:'unavailable'});
    expect(missing).toContain('未检测到 CLI');
    expect(missing).toContain('此页不会自动安装');
    const auth=engine({...fixture,health:'unauthenticated'});
    expect(auth).toContain('需要登录');
    expect(auth).toContain('此页不读取或保存凭据');
  });
  it('labels offline engine facts as last-known and disables actions',()=>{
    const html=engine(fixture,false);
    expect(html).toContain('上次探测状态（离线）');
    expect(html).toMatch(/<button[^>]*disabled[^>]*>检测引擎<\/button>/);
    expect(html).toMatch(/<button[^>]*disabled[^>]*>设为新会话默认引擎<\/button>/);
  });
});
