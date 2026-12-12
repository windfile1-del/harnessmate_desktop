import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import type { Session } from '@harnessmate/protocol';
import { KernelDatabase } from '../src/db/kernel-db.js';
import { SessionDataRepository } from '../src/plugins/session-data-default/repository.js';

it('updates project metadata in place and safeguards a concurrent change of root or bound session', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(),'hm-settings-repo-'));
  const db = new KernelDatabase(path.join(scratch,'testing.db'));
  try {
    const repo = new SessionDataRepository(db.createScopedSqlResource(() => {}));
    repo.ensureMigrated();
    const original=path.join(scratch,'original');
    const target=path.join(scratch,'target');
    const registered=path.join(scratch,'registered');
    const testRoot=path.join(scratch,'unbound');
    fs.mkdirSync(original);fs.mkdirSync(target);
    fs.writeFileSync(path.join(original,'sentinel'),'old stays');
    fs.writeFileSync(path.join(target,'sentinel'),'new stays');
    const meta=(p:string)=>({path:p,isGitRepo:false,gitBranch:null});
    repo.createWorkspace({id:'ws',name:'old',rootPath:original,isGitRepo:true,gitBranch:'main',createdAt:5},'session-data');
    repo.createWorkspace({id:'other',name:'registered',rootPath:registered,isGitRepo:false,gitBranch:null,createdAt:6});
    expect(()=>repo.updateWorkspaceSettings('ws',original,'not-applied',meta(path.join(registered,'nested')))).toThrow('重叠');
    expect(repo.getWorkspace('ws')?.name).toBe('old');
    expect(repo.updateWorkspaceSettings('ws',original,'new',meta(target))).toMatchObject({id:'ws',rootPath:target,name:'new',isGitRepo:false,gitBranch:null,createdAt:5});
    expect(()=>repo.updateWorkspaceSettings('ws',original,'stale')).toThrow('已更改');
    expect(fs.readFileSync(path.join(original,'sentinel'),'utf8')).toBe('old stays');
    expect(fs.readFileSync(path.join(target,'sentinel'),'utf8')).toBe('new stays');
    const session: Session={id:'bound',workspaceId:'ws',harnessId:'codex',harnessKind:'codex',
      nativeSessionId:null,participatingHarnesses:['codex'],contextSyncMode:'auto',cwd:target,title:'before',status:'archived',
      model:null,reasoningEffort:null,permissionMode:'manual',lastSeq:0,usage:null,pendingApprovalCount:0,createdAt:9,updatedAt:9};
    expect(()=>repo.createSession(session,{expectedWorkspaceRootPath:original})).toThrow('期间已更改');
    expect(repo.getSession('bound')).toBeNull();
    repo.createSession(session,{expectedWorkspaceRootPath:target});
    expect(()=>repo.updateWorkspaceSettings('ws',target,'not-applied',meta(testRoot))).toThrow('包括归档');
    expect(repo.updateWorkspaceSettings('ws',target,'renamed-with-session')).toMatchObject({id:'ws',rootPath:target,name:'renamed-with-session'});
    expect(repo.getSession('bound')).toMatchObject({id:'bound',workspaceId:'ws',cwd:target,status:'archived'});
  } finally {
    db.close();
    fs.rmSync(scratch,{recursive:true,force:true});
  }
});
