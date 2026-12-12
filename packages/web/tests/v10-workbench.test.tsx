import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { Answer } from '../src/plugins/v10-html-native/Answer';
import { resolveCommand, type CommandCatalog } from '../src/plugins/v10-html-native/commands';
import { redactedPreview } from '../src/plugins/v10-html-native/ParallelPages';
import type { PortableSessionBundleV2 } from '@harnessmate/protocol';
import { Dashboard } from '../src/plugins/v10-html-native/Dashboard';
import { findEntries } from '../src/plugins/v10-html-native/QuickFind';
import { disabledProvider, ServiceNotice } from '../src/plugins/v10-html-native/OptionalService';
import type { DeskApp } from '../src/plugins/v10-html-native/desk-types';

function fixture() {
  const workspace={id:'w1', name:'Project One', rootPath:'D:/first'};
  return {
    workspace, workspaces:[workspace,{id:'w2', name:'Project Two', rootPath:'D:/second'}],
    sessions:[
      {id:'s1',workspaceId:'w1',title:'布局优化',updatedAt:1000,harnessId:'Codex',status:'idle'},
      {id:'s2',workspaceId:'w2',title:'待处理请求',updatedAt:2000,harnessId:'Other',status:'awaiting_approval'},
      {id:'s3',workspaceId:'w1',title:'旧记录',updatedAt:3000,harnessId:'Codex',status:'archived'},
    ],
    plugins:[{id:'provider',instanceId:'local',enabled:false,provides:['session.inbox.v1']}],
    harnesses:[], pinned:new Set(), connected:true,
    chooseWorkspace:vi.fn(),go:vi.fn(),openSession:vi.fn(),
  } as unknown as DeskApp;
}

it('formats assistant GFM, keeps HTML inert, and never embeds third-party media',()=>{
  const text=['## 结果','','**完成**','','|A|B|','|---|---|','|1|2|','',
    '```ts','const a = 1;','```','','<script>alert(1)</script>','',
    '![像素](https://example.invalid/x) [无效](javascript:alert) [文档](https://example.org/)'].join('\n');
  const html=renderToStaticMarkup(<Answer text={text}/>);
  expect(html).toContain('<h2>结果</h2>');
  expect(html).toContain('<strong>完成</strong>');
  expect(html).toContain('<table>');
  expect(html).toContain('复制代码');
  expect(html).not.toMatch(/<script|<img|javascript:|example.invalid/);
  expect(html).toContain('rel="noopener noreferrer"');
});

it('keeps the project list scoped, shows saved drafts and includes global approval items',()=>{
  const html=renderToStaticMarkup(<Dashboard app={fixture()} draftIds={new Set(['s1'])} open={vi.fn()} onNew={vi.fn()}/>);
  expect(html).toContain('布局优化');
  expect(html).toContain('<small>草稿</small>');
  expect(html).not.toContain('旧记录');
  expect(html.split('全部项目')[1]).toContain('待处理请求');
});

it('finds projects by path, matches sessions across multiple terms, and navigates without guessing IDs',()=>{
  const app=fixture();
  findEntries(app,[],'D:/second')[0]?.run();
  expect(app.chooseWorkspace).toHaveBeenCalledWith('w2');
  expect(app.go).toHaveBeenCalledWith('home');
  findEntries(app,[],'one CODEX 布局')[0]?.run();
  expect(app.openSession).toHaveBeenCalledWith('s1');
  expect(findEntries(app,[],'旧记录')).toHaveLength(0);
  findEntries(app,[],'mcp')[0]?.run();
  expect(app.go).toHaveBeenCalledWith('connect',undefined,'mcp');
});

it('links a single disabled provider and avoids assuming a binding with multiple providers',()=>{
  const app=fixture();
  expect(disabledProvider(app,'session.inbox.v1')?.instanceId).toBe('local');
  expect(renderToStaticMarkup(<ServiceNotice app={app} service="session.inbox.v1" label="通知"/>)).toContain('通知插件已停用');
  expect(disabledProvider({...app,plugins:[...app.plugins,...app.plugins]},'session.inbox.v1')).toBeUndefined();
  expect(app.go).not.toHaveBeenCalled();
});

it('uses the current catalog and session for commands and refuses unavailable actions',()=>{
  const catalog:CommandCatalog={
    commands:[{command:'plan',description:'规划'},{command:'model',description:'模型',supported:false,reason:'未就绪'}],
    pluginActions:[{kind:'program',program:'collect',pluginName:'Test',pluginId:'fixture',command:'notes',description:'笔记'}],
  };
  expect(resolveCommand('/plan first\nsecond',catalog,'a/b','h')).toEqual({
    path:'/api/v1/sessions/a%2Fb/commands',body:{command:'plan',args:'first\nsecond',harnessId:'h'},
  });
  expect(resolveCommand('/notes hello',catalog,'s','h')?.path).toBe('/api/v1/plugins/actions/s');
  expect(()=>resolveCommand('/model',catalog,'s','h')).toThrow('未就绪');
  expect(()=>resolveCommand('/unknown',catalog,'s','h')).toThrow();
  expect(resolveCommand('/some/path',catalog,'s','h')).toBeUndefined();
});

it('exports Markdown only after backend redaction and respects tool inclusion',()=>{
  const packet={redacted:true,session:{title:'会话',cwd:'secret-path'},events:[
    {type:'message.user',payload:{text:'问题'}},
    {type:'tool.call.started',payload:{summary:'步骤摘要',input:'secret-input'}},
    {type:'message.assistant.completed',payload:{text:'回答'}},
  ]} as unknown as PortableSessionBundleV2;
  expect(redactedPreview(packet,false,true)).toBe('# 会话\n\n## 用户\n\n问题\n\n## 回复\n\n回答');
  expect(redactedPreview(packet,true,true)).toContain('步骤摘要');
  expect(redactedPreview(packet,true,true)).not.toContain('secret-');
  expect(()=>redactedPreview({...packet,redacted:false},true,true)).toThrow();
});
