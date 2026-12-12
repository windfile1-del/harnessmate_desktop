import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { RuntimeRequestDto } from '@harnessmate/plugin-api';
import type { Session } from '@harnessmate/protocol';
import { ReviewCard, WorkPage } from '../src/plugins/v10-html-native/WorkPages';
import type { DeskApp } from '../src/plugins/v10-html-native/desk-types';

function app(fields: Partial<DeskApp>={}):DeskApp {
  return { route:{page:'history'}, sessions:[], workspaces:[], harnesses:[], ...fields } as DeskApp;
}
function pending(fields:Partial<RuntimeRequestDto>={}):RuntimeRequestDto {
  return {requestId:'actual-versioned-id',sessionId:'s',workspaceId:'w',version:3,idempotencyKey:'req',deadlineAtMs:Date.now()+60_000,
    status:'pending',delivery:'pending',closed:false,origin:{providerInstanceId:'driver',driverGeneration:'gen',nativeRequestId:1,turnId:'turn'},
    approval:{kind:'command_approval',toolName:'Check',summary:'Read the real request',riskLevel:'critical',supportedDecisions:['deny','allow_once']},...fields};
}
describe('approved V10 clean-room work pages',()=>{
  it('renders the archive only from host-provided sessions',()=>{
    const s={id:'from-host',title:'Real title',workspaceId:'w',harnessKind:'codex',harnessId:'codex',status:'idle',updatedAt:1} as Session;
    const html=renderToStaticMarkup(<WorkPage app={app({sessions:[s]})}/>);
    expect(html).toContain('data-view="history"');
    expect(html).toContain('Real title');
    expect(html).not.toContain('北岸工作区');
  });
  it('gates critical allow and omits unoffered native actions',()=>{
    expect(renderToStaticMarkup(<ReviewCard app={app()} value={pending()} refresh={()=>{}}/>)).toMatch(/disabled="">仅本次允许/);
    const html=renderToStaticMarkup(<ReviewCard app={app()} value={pending({presentation:{canAnswer:true,allowedOptionIds:[],options:[{optionId:'no',kind:'allow_once',label:'hidden action'}]}})} refresh={()=>{}}/>);
    expect(html).not.toContain('hidden action');
    expect(html).toContain('不会推断或扩大权限');
  });
  it('uses approved native names and exact supported form descriptors without scope widening',()=>{
    const html=renderToStaticMarkup(<ReviewCard app={app()} value={pending({presentation:{
      canAnswer:true, kind:'elicitation', allowedOptionIds:['once','wide'],options:[
        {optionId:'once',kind:'allow_once',name:'批准本次',scope:'once'},
        {optionId:'wide',kind:'allow_once',name:'绕过范围',scopeWidening:true}],
      formSpec:{supported:true,mode:'form',message:'Native question',requiredFields:['label'],
        fields:[{name:'label',type:'string',required:true}]} }})} refresh={()=>{}}/>);
    expect(html).toContain('批准本次');
    expect(html).not.toContain('绕过范围');
    expect(html).toContain('Native question');
    expect(html).toContain('提交表单');
  });
  it('keeps expired requests read-only and credentials transient',()=>{
    expect(renderToStaticMarkup(<ReviewCard app={app()} value={pending({deadlineAtMs:Date.now()-30_000})} refresh={()=>{}}/>)).not.toContain('仅本次允许');
    const html=renderToStaticMarkup(<ReviewCard app={app()} value={pending({approval:{kind:'secret_request',toolName:'Credential',secretSpec:{prompt:'A credential is required.'}}})} refresh={()=>{}}/>);
    expect(html).toContain('type="password"');
    expect(html).toContain('不写入聊天记录');
  });
});
