import {renderToStaticMarkup} from 'react-dom/server';
import type { PortableSessionBundleV2, Session } from '@harnessmate/protocol';
import {expect, test} from 'vitest';
import {ParallelPages,redactedPreview} from '../src/plugins/v10-html-native/ParallelPages';
import type {DeskApp} from '../src/plugins/v10-html-native/desk-types';

test('parallel starts on the approved V10 standalone page, without an old component or made-up batch',()=>{
  const app={route:{page:'parallel'},session:null,sessions:[],harnesses:[],api:{},go:()=>{}} as unknown as DeskApp;
  const html=renderToStaticMarkup(<ParallelPages app={app}/>);
  expect(html).toContain('data-view="parallel"');
  expect(html).toContain('p6-page-head');
  expect(html).toContain('新建并行任务');
  expect(html).not.toContain('液态玻璃总控大屏');
  expect(html).toContain('请先选择作为合回目标的主会话');
});
test('new batch planning is a distinct page, and cannot launch without a real backend board',()=>{
  const app={route:{page:'batch-new'},session:null,sessions:[],harnesses:[],api:{},go:()=>{}} as unknown as DeskApp;
  const html=renderToStaticMarkup(<ParallelPages app={app}/>);
  expect(html).toContain('data-view="batch-new"');
  expect(html).toContain('p7-batch-inputs');
  expect(html).toContain('思考强度 A');
  expect(html).toContain('思考强度 B');
  expect(html).toMatch(/disabled="">准备两条工作树/);
});
test('redacted preview omits raw tool arguments, attachment data, draft, and structured workspace path',()=>{
  const b={redacted:true,session:{title:'QA',cwd:'private-path'},events:[
    {type:'message.user',payload:{text:'review me',draft:'raw-draft',attachments:['private-attachment']}},
    {type:'tool.call.started',payload:{summary:'safe terse summary',input:{token:'raw-token'}}},
    {type:'approval.resolved',payload:{secret:'raw-secret'}},
  ]} as unknown as PortableSessionBundleV2;
  expect(redactedPreview(b,false)).not.toContain('safe terse summary');
  const json=redactedPreview(b,true);
  expect(JSON.parse(json).content).toEqual([{type:'用户',text:'review me'},{type:'工具记录',text:'safe terse summary'}]);
  expect(json).not.toMatch(/private-path|raw-draft|private-attachment|raw-token|raw-secret/);
  expect(()=>redactedPreview({...b,redacted:false},true)).toThrow('后端未确认脱敏');
});
test('fork offers separate full and user-summary routes but preserves workspace-only restrictions',()=>{
  const session={id:'test',title:'原始会话',harnessId:'qa',workspaceId:'work'} as Session;
  const app={route:{page:'work-fork',id:'test'},session,sessions:[session],harnesses:[],workspaces:[],api:{},go:()=>{}} as unknown as DeskApp;
  const html=renderToStaticMarkup(<ParallelPages app={app}/>);
  expect(html).toContain('原始会话');
  expect(html).toContain('只保留你写的目标和结论');
  expect(html).not.toMatch(/name="fork-scope" disabled/);
  const worktree=renderToStaticMarkup(<ParallelPages app={{...app,session:{...session,worktreeBranch:'scratch'},sessions:[{...session,worktreeBranch:'scratch'}]}}/>);
  expect(worktree).toContain('独立工作树会话暂不支持摘要分叉');
});
