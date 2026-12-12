import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { KernelDatabase } from '../src/db/kernel-db.js';
import { ApprovalCenterService } from '../src/plugins/requests-default/rules.js';

const base = {name:'rule to edit',pattern:'^isolated annotation$',reason:'keep exact detection',target:'command',severity:'medium',enabled:true} as const;

describe('V10 local atomic risk rule edits',()=>{
  it('keeps the same row identity, rule order and active matching, preventing stale writers and weakening',()=>{
    const directory=mkdtempSync(path.join(os.tmpdir(),'hm-rule-cas-'));
    const file=path.join(directory,'kernel.db');
    const first=new KernelDatabase(file),second=new KernelDatabase(file);
    try{
      const a=new ApprovalCenterService(first,'qa-rule-owner');
      const b=new ApprovalCenterService(second,'qa-rule-owner');
      const old=a.addCustomRule({...base,id:'qa.stable'});
      a.addCustomRule({...base,id:'qa.neighbor',name:'neighbor'});
      const next={...base,name:'changed',reason:'updated rationale',severity:'high' as const};
      expect(a.updateCustomRule(old.id,base,next)).toEqual({...next,id:old.id,builtin:false});
      expect(b.listCustomRules().map(r=>[r.id,r.name])).toEqual([[old.id,'changed'],['qa.neighbor','neighbor']]);
      expect(()=>b.updateCustomRule(old.id,base,{...base,name:'stale'})).toThrow(/已更新/);
      expect(()=>b.updateCustomRule(old.id,next,{...next,enabled:false})).toThrow(/不能降低/);
      expect(()=>b.updateCustomRule(old.id,next,{...next,severity:'medium'})).toThrow(/不能降低/);
      expect(()=>b.updateCustomRule(old.id,next,{...next,pattern:'^different$'})).toThrow(/不能降低/);
      expect(()=>b.updateCustomRule(old.id,next,{...next,pattern:'['})).toThrow(/无效的正则/);
      expect(()=>b.updateCustomRule(old.id,next,{...next,reason:'  '})).toThrow(/不能为空/);
      expect(b.listCustomRules()[0]).toEqual({...next,id:old.id,builtin:false});
    }finally{second.close();first.close();rmSync(directory,{force:true,recursive:true});}
  });

  it('rejects built-in edits and allows valid fields to change on a disabled rule before it is enabled',()=>{
    const db=new KernelDatabase(':memory:');
    try{
      const svc=new ApprovalCenterService(db);
      const builtin=svc.listRules().find(r=>r.builtin);
      expect(builtin).toBeDefined();
      expect(()=>svc.updateCustomRule(builtin!.id,base,base)).toThrow(/内置/);
      const prior={...base,enabled:false};
      const old=svc.addCustomRule(prior);
      const changed={...base,pattern:'^safe$','target':'file_path' as const,enabled:true};
      expect(svc.updateCustomRule(old.id,prior,changed)).toEqual({...changed,id:old.id,builtin:false});
    }finally{db.close();}
  });
});
