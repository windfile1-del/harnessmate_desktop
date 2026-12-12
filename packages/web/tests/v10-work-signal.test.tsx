import { it,expect } from 'vitest';
import type { CanonicalEvent, Session } from '@harnessmate/protocol';
import { renderToStaticMarkup } from 'react-dom/server';
import { canSettle,groupSummary,newFinish,sceneFor } from '../src/plugins/v10-html-native/WorkSignal';
import type { Run,Step } from '../src/plugins/v10-html-native/RoomProjection';
import { BindingMap } from '../src/plugins/management/BindingMap';

const idle={id:'test',workspaceId:'w',status:'idle',pendingApprovalCount:0} as Session;
const ev=(seq:number,type:CanonicalEvent['type'],sessionId='test'):CanonicalEvent=>({
  sessionId,turnId:'new',seq,createdAt:seq*1100,type,payload:{},
});
const done=[ev(1,'message.user'),ev(2,'tool.call.started'),ev(4,'turn.completed')];
it('ignores history, replay, other sessions, interrupted work, failures, and a subsequent turn',()=>{
  expect(newFinish(done,2,idle)).toEqual({seq:4,sessionId:'test',turnId:'new',elapsed:3300});
  expect(newFinish(done,4,idle)).toBeUndefined();
  expect(newFinish([ev(4,'turn.completed','other')],2,idle)).toBeUndefined();
  for(const type of ['turn.cancelled','turn.failed','turn.started','message.user'] as const){
    expect(newFinish([...done,ev(5,type)],1,idle)).toBeUndefined();
  }
  expect(newFinish(done,2,{...idle,status:'running'})?.seq).toBe(4);
  expect(newFinish(done,2,{...idle,status:'error'})).toBeUndefined();
  expect(newFinish(done,2,{...idle,importMode:'mirror'})).toBeUndefined();
});

it('scopes scenery to the selected project and gives pending approvals priority',()=>{
  const working={...idle,status:'running'} as Session;
  const waiting={...idle,id:'waiting',pendingApprovalCount:1};
  const app={sessions:[working,waiting],session:working,connected:true,workspace:{id:'w'},route:{page:'home'}} as Parameters<typeof sceneFor>[0];
  expect(sceneFor(app)).toMatchObject({state:'waiting',focus:waiting});
  expect(sceneFor({...app,connected:false}).state).toBe('offline');
  expect(sceneFor({...app,route:{page:'work'}}).state).toBe('working');
  expect(sceneFor({...app,sessions:[{...waiting,workspaceId:'other'}]}).state).toBe('idle');
  expect(sceneFor({...app,sessions:[idle],finish:{seq:5,turnId:'new',sessionId:'test'}}).state).toBe('finished');
});

it('keeps manually inspected, marked, interrupted or approval steps visible',()=>{
  const step:Step={id:'x',icon:'git',title:'写入',state:'ok',detail:''};
  const run:Run={id:'r',state:'ready',at:0,steps:[step,{...step,id:'y',icon:'terminal'}]};
  expect(canSettle(run,{},[])).toBe(true);
  expect(groupSummary(run)).toBe('1 次改动 · 1 条命令');
  expect(canSettle(run,{x:true},[])).toBe(false);
  expect(canSettle(run,{},['y'])).toBe(false);
  expect(canSettle({...run,state:'cancelled'}, {}, [])).toBe(false);
  expect(canSettle({...run,steps:[{...step,state:'blocking'}]}, {}, [])).toBe(false);
  expect(canSettle({...run,steps:[{...step,requestId:'pending'}]}, {}, [])).toBe(false);
});

it('distinguishes current, preview and unavailable providers, deduplicating registrations',()=>{
  const peers=['one','two','two','three'].map(instanceId=>({instanceId,pluginId:'peer',name:instanceId,
    contract:'example',sourceKind:'bundled',state:instanceId==='three'?'DISABLED':'ACTIVE',version:'1'}));
  const html=renderToStaticMarkup(<BindingMap contracts={['example']} providers={peers} contract="example"
    scope="工作区" bindings={{example:'one'}} target="two" pending={false} onChoose={()=>{}}/>);
  expect(html).toContain('data-route="bound"');
  expect(html).toContain('data-route="preview"');
  expect(html).toContain('未就绪');
  expect(html.match(/title="two"/g)).toHaveLength(1);
});
