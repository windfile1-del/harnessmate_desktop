import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { it, expect } from 'vitest';
import { createDaemon } from '../src/server/app.js';

it('loads a separate Codex profile, reads quota, signs in and out and keeps the directory on disable',async()=>{
  const root=fs.mkdtempSync(path.join(process.env.HARNESSMATE_TEST_TMP??os.tmpdir(),'hm-managed-'));
  const id='codex-'+randomUUID();
  const cli=path.join(root,'test-cli.cjs');
  fs.writeFileSync(cli,`
    const fs=require('node:fs'),path=require('node:path');
    const file=path.join(process.env.CODEX_HOME,'test-state');
    const send=o=>console.log(JSON.stringify({jsonrpc:'2.0',...o}));
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      const {id,method}=JSON.parse(line);
      if(id==null)return;
      let result={};
      if(method==='account/read')result={requiresOpenaiAuth:true,account:fs.existsSync(file)?{type:'chatgpt',email:'mock@example.test'}:null};
      if(method==='account/login/start'){
        if(!file.includes('codex-profiles'))throw Error('missing isolation');
        fs.writeFileSync(file,'ok');
        result={type:'chatgptDeviceCode',loginId:'test',userCode:'TEST-ONLY',verificationUrl:'https://auth.openai.com/codex/device'};
        setTimeout(()=>send({method:'account/login/completed',params:{loginId:'test',success:true}}),50);
      }
      if(method==='account/logout')fs.unlinkSync(file);
      if(method==='account/rateLimits/read')result={rateLimits:{primary:{usedPercent:32,windowDurationMins:300},secondary:{}}};
      send({id,result});
    });`);
  const daemon=createDaemon({dataDir:root,port:0,hostOverride:'127.0.0.1'});
  try{
    await daemon.start();
    const url='/api/v1/plugins/harness-codex/settings';
    async function configure(enabled:boolean){
      const res=await daemon.app.inject({method:'PUT',url,payload:{config:{binaryPath:process.execPath,extraArgs:[cli],
        instances:[{driverId:'codex',instanceId:id,displayName:'Sandbox',enabled,managedHome:true,extraArgs:[cli]}]}}});
      expect(res.statusCode,res.body).toBe(200);
    }
    await configure(true);
    const info=(await daemon.app.inject('/api/v1/harnesses')).json().harnesses.find((h:{id:string})=>h.id===id);
    expect(info).toMatchObject({providerPluginId:'core.harness.codex',providerInstanceId:'harness-codex',providerRunId:expect.any(String)});
    const action=async(action:string,flowId?:string)=>{
      const res=await daemon.app.inject({method:'POST',url:'/api/v1/plugin-instances/harness-codex/routes/account',
        payload:{action,flowId,harnessId:id,runId:info.providerRunId}});
      expect(res.statusCode,res.body).toBe(200);
      return res.json().value;
    };
    expect((await action('read')).kind).toBe('signedOut');
    const flow=await action('start');
    await new Promise(resolve=>setTimeout(resolve,300));
    expect((await action('status',flow.flowId)).status).toBe('succeeded');
    const home=path.join(root,'codex-profiles',id);
    expect(fs.existsSync(path.join(home,'test-state'))).toBe(true);
    const adapter=daemon.registry.get(id);
    const usage=await adapter?.readUsageLimits?.();
    expect(usage?.rateLimits).toEqual([expect.objectContaining({usedPercent:32})]);
    expect(usage?.accountLabel).toBe('mock@example.test');
    expect((await action('logout')).kind).toBe('signedOut');
    await configure(false);
    expect(daemon.registry.get(id)).toBeUndefined();
    expect(fs.existsSync(home)).toBe(true);
  }finally{
    await daemon.stop();
    fs.rmSync(root,{recursive:true,force:true,maxRetries:5});
  }
},90000);
