import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { registerPluginCustomization, listenForPluginConfirmations } from '../src/plugin-customization';

const mocks = vi.hoisted(() => ({ handle: vi.fn(), picker: vi.fn(), confirm: vi.fn(), reveal: vi.fn() }));
vi.mock('electron', () => ({
  ipcMain: {handle:mocks.handle}, dialog:{showOpenDialog:mocks.picker,showMessageBox:mocks.confirm},
  shell:{showItemInFolder:mocks.reveal},
}));
afterEach(()=>vi.clearAllMocks());

function setup() {
  const dir = fs.realpathSync(process.cwd());
  const sent: Record<string,unknown>[] = [];
  const child = Object.assign(new EventEmitter(), {connected:true, send:vi.fn((msg) => {
    sent.push(msg.request);
    const result = msg.request.action==='preview' ? {version:'1.0.1',digest:'reviewed',expected:'old'} : {digest:'old'};
    child.emit('message',{type:'harnessmate:plugin-result', requestId:msg.requestId, result});
  })});
  const event = {} as IpcMainInvokeEvent;
  mocks.picker.mockResolvedValue({filePaths:[dir]});
  mocks.confirm.mockResolvedValue({response:1});
  registerPluginCustomization(e=>e===event,()=>({child:child as unknown as ChildProcess,win:{} as BrowserWindow}));
  const invoke = mocks.handle.mock.calls[0]![1];
  return { invoke, sent, event, dir };
}

it('rejects subframes and unrecognized requests before picking any folder',async()=>{
  const {invoke,event,sent}=setup();
  await expect(invoke({},'watch','core.test')).rejects.toThrow();
  await expect(invoke(event,'watch','../test')).rejects.toThrow();
  await expect(invoke(event,'preview','core.test')).rejects.toThrow();
  expect(sent).toEqual([]);
  expect(mocks.picker).not.toHaveBeenCalled();
});

it('uses a native confirmation with cancel as default and binds both digests to the chosen directory',async()=>{
  const {invoke,event,sent,dir}=setup();
  await invoke(event,'watch','core.test','ignored');
  expect(mocks.confirm.mock.calls[0]![1]).toMatchObject({defaultId:0,cancelId:0,detail:expect.stringContaining('reviewed')});
  expect(sent).toEqual([{id:'core.test',action:'preview',directory:dir},
    {id:'core.test',action:'watch',directory:dir,digest:'reviewed',expected:'old'}]);
});

it('cancels without activation',async()=>{
  const {invoke,event,sent}=setup();
  mocks.confirm.mockResolvedValueOnce({response:0});
  expect(await invoke(event,'install','core.test')).toBeNull();
  expect(sent.map(req=>req.action)).toEqual(['preview']);
});

it('keeps ordinary approval separate from peer approval for a session project',async()=>{
  const child=Object.assign(new EventEmitter(),{connected:true,send:vi.fn()});
  const win={isDestroyed:()=>false} as BrowserWindow;
  listenForPluginConfirmations(child as unknown as ChildProcess,()=>win);
  const msg={type:'harnessmate:plugin-confirm',sessionId:'current-session',requestId:'1',watch:true,
    review:{id:'user.plugin',version:'1.0.0',digest:'reviewed',directory:'D:/project',builtin:false}};
  for(const [response,decision] of ['cancel','ordinary','peer'].entries()){
    mocks.confirm.mockResolvedValueOnce({response});
    child.emit('message',msg);
    await vi.waitFor(()=>expect(child.send).toHaveBeenCalledWith(
      {type:'harnessmate:plugin-decision',requestId:'1',decision},expect.any(Function)));
  }
  expect(mocks.confirm.mock.calls[0]![1].detail).toContain('current-session');
});
