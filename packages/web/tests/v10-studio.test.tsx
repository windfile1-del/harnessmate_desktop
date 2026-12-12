import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it,vi} from 'vitest';
import type {GitWorktreeEntry} from '@harnessmate/protocol';
import {TreeActions,mergePair} from '../src/plugins/v10-html-native/GitActions';
import {cleanOutput} from '../src/plugins/v10-html-native/TerminalPanel';
import type {DeskApp} from '../src/plugins/v10-html-native/desk-types';
import {WorkspacePages} from '../src/plugins/v10-html-native/WorkspacePages';
import {PolicyEditor,FailoverPanel} from '../src/plugins/v10-html-native/Failover';

const base={branch:'main',headSha:'a'.repeat(40),dirtyCount:0,isMain:true} as GitWorktreeEntry;
const tree={...base,branch:'topic',headSha:'b'.repeat(40),isMain:false,linkedSessionIds:['s']};
const app={connected:true,route:{page:'plugin-pages'},sessions:[{id:'s',status:'idle'}],api:{get:vi.fn()}} as unknown as DeskApp;

it('requires clean, attached, distinct heads for merge and pins both revisions',()=>{
  expect(mergePair(base,tree)).toEqual({baseBranch:'main',headBranch:'topic',baseSha:base.headSha,headSha:tree.headSha});
  for(const props of [{locked:true},{dirtyCount:1},{isMain:true},{branch:'main'},{headSha:''},{branch:''},{prunable:true}])
    expect(mergePair(base,{...tree,...props})).toBeUndefined();
  expect(mergePair({...base,dirtyCount:2},tree)).toBeUndefined();
  expect(mergePair(undefined,tree)).toBeUndefined();
});
it('blocks deletion for live sessions, terminals and pending changes, and hides merge until preview',()=>{
  const render=(changes:Partial<GitWorktreeEntry>,blockers=0)=>renderToStaticMarkup(
    <TreeActions app={app} path="/worktrees" base={base} tree={{...tree,...changes}} busy={false} blockers={blockers} execute={vi.fn()}/>
  );
  const disabled=/disabled="">删除工作树/;
  expect(render({})).toMatch(disabled);
  expect(render({linkedSessionIds:[]},1)).toMatch(disabled);
  expect(render({linkedSessionIds:[],dirtyCount:1})).toMatch(disabled);
  const clean=render({linkedSessionIds:[]});
  expect(clean).not.toMatch(disabled);
  expect(clean).not.toContain('合并到 main');
});
it('removes terminal control sequences, OSC and overwritten lines without rendering markup',()=>{
  expect(cleanOutput('\x1b]0;title\x07\x1b[32mok\x1b[0m\r\n1%\r100%')).toBe('ok\n100%');
  expect(cleanOutput('plain <b>text</b>')).toBe('plain <b>text</b>');
});
it('requires the layout bridge and handles withdrawn page registrations',()=>{
  const html=renderToStaticMarkup(<WorkspacePages app={{...app,route:{page:'plugin-pages',id:'gone'}}} pages={[]} context={{}}/>);
  expect(html).toContain('原页面已不可用');
  expect(html).toContain('桌面应用');
  expect(html).not.toContain('<iframe');
});
it('has no speculative failover action or writable defaults before loading policy',()=>{
  const html=renderToStaticMarkup(<><PolicyEditor app={app}/><FailoverPanel root="/s" app={app} locked={false}/></>);
  expect(html).toContain('查看候选引擎');
  expect(html).not.toContain('保存故障转移策略');
  expect(html).not.toContain('重试上次失败');
  expect(app.api.get).not.toHaveBeenCalled();
});
