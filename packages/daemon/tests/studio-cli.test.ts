import { expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { resolveBinary, spawnCliProcess } from '../src/harnesses/process.js';

it('rejects directories and missing explicit overrides without falling back to PATH',async()=>{
  expect(await resolveBinary('node',os.tmpdir())).toBeNull();
  expect(await resolveBinary('node',path.join(os.tmpdir(),'absent-fixture','node'))).toBeNull();
});
it.runIf(process.platform==='win32')('resolves npm siblings and launches a quoted Windows shim with spaces',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm cli '));
  const stem=path.join(dir,'studio-mock');
  try{
    vi.stubEnv('PATH','"'+dir+'"');
    fs.writeFileSync(stem,'#!/bin/sh');
    expect(await resolveBinary('studio-mock')).toBeNull();
    fs.writeFileSync(stem+'.ps1','exit 1');
    fs.writeFileSync(stem+'.cmd','@echo %~1\r\n');
    for(const file of ['studio-mock',stem,'"'+stem+'.cmd"',stem+'.ps1']){
      expect(await resolveBinary(file)).toBe(stem+'.cmd');
    }
    const child=spawnCliProcess(stem+'.cmd',['fixture works'],{cwd:dir});
    let text='';
    child.stdout!.on('data',s=>{text+=s;});
    child.stdin!.end();
    const code=await new Promise<number|null>((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
    expect(code).toBe(0);
    expect(text.trim()).toBe('fixture works');
  }finally{vi.unstubAllEnvs();fs.rmSync(dir,{recursive:true,force:true});}
});
