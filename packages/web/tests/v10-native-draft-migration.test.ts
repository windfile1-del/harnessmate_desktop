import { expect,it } from 'vitest';
import { createDeskApi } from '../src/plugins/v10-html-native/desk-api';
import { legacyDraft } from '../src/plugins/v10-html-native/use-desk-app';

it('preserves only draft text and valid unique attachments, not auxiliary or provider state',()=>{
  const item={id:'one',kind:'file_ref',name:'note.txt',relativePath:'note.txt'};
  expect(legacyDraft({text:'  unsent\n',attachments:[{},item,item],terminalContexts:[{text:'other'}]}))
    .toEqual({text:'  unsent\n',attachments:[item]});
  expect(legacyDraft(null)).toEqual({text:'',attachments:[]});
});

it('reads exact draft scope, and refuses writes, cross-session reads and instance override',async()=>{
  const calls:unknown[]=[];
  const bridge={call:async<T>()=>({} as T),services:{call:async<T>(...args:unknown[])=>{
    calls.push(args);return {value:{ok:true,value:{state:{text:'unsent'}}}} as T;
  }}};
  const api=createDeskApi(bridge);
  const scope={sessionId:'s',workspaceId:'w'};
  await expect(api.invoke('chat.view.v1','readViewState',[{sessionId:'s'}],scope)).resolves.toEqual({state:{text:'unsent'}});
  await expect(api.invoke('chat.view.v1','readViewState',[{sessionId:'other'}],scope)).rejects.toMatchObject({status:403});
  await expect(api.invoke('chat.view.v1','readViewState',[{sessionId:'s'}],{...scope,instanceId:'external'})).rejects.toMatchObject({status:403});
  await expect(api.invoke('chat.view.v1','writeViewState',[{sessionId:'s'}],scope)).rejects.toMatchObject({status:403});
  expect(calls).toHaveLength(1);
});
