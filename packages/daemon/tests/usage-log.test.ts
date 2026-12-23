import { expect,it } from 'vitest';
import { KernelDatabase } from '../src/db/kernel-db.js';
import { SessionDataRepository } from '../src/plugins/session-data-default/repository.js';

it('pages locally by run, differences legacy totals, prefers stored usage and never forwards tool data',()=>{
  const db=new KernelDatabase(':memory:');
  try {
    const repo=new SessionDataRepository(db.createScopedSqlResource(()=>{}));
    repo.ensureMigrated();
    db.getDatabaseSync().exec(`
      INSERT INTO workspaces (id,name,root_path,is_git_repo,created_at) VALUES ('w','Demo','D:/demo',0,1);
      INSERT INTO sessions (id,title,workspace_id,harness_id,harness_kind,cwd,status,permission_mode,last_seq,created_at,updated_at)
        VALUES ('s','Title','w','a','codex','D:/demo','idle','default',0,1,1);
    `);
    for(const n of [1,2,3,4,5]){
      repo.startSessionRun({runId:String(n),sessionId:'s',turnId:String(n),instanceId:'a',driverId:'codex',
        status:'completed',startedAt:100*n,endedAt:100*n+50,usage:n===5?{inputTokens:0,outputTokens:1,costUsd:0}:null});
    }
    const event=(turn:number,type:string,payload:object)=>{
      db.getDatabaseSync().prepare("INSERT INTO session_events VALUES ('s',(SELECT count(*)+1 FROM session_events),?,?,?,?)")
        .run(type,String(turn),JSON.stringify(payload),100*turn+15);
    };
    event(1,'usage.updated',{usage:{inputTokens:10,outputTokens:2,costUsd:1}});
    event(2,'usage.updated',{usage:{inputTokens:20,outputTokens:5,costUsd:1}});
    event(2,'usage.updated',{usage:{inputTokens:31,outputTokens:7,costUsd:1}});
    event(2,'message.assistant.delta',{actualModel:'real',text:'secret'});
    event(2,'tool.call.started',{toolName:'read',input:'secret'});
    event(3,'usage.updated',{delta:{inputTokens:4,outputTokens:1,costUsd:0.3},usage:{inputTokens:99,outputTokens:12}});
    event(3,'usage.updated',{delta:{inputTokens:5,outputTokens:2,costUsd:0.1}});
    const page=repo.listUsageLog({limit:3});
    expect(page.rows.map(r=>r.usageSource)).toEqual(['run','unknown','events']);
    expect(page.rows[2]?.usage).toEqual({inputTokens:9,outputTokens:3,costUsd:0.4});
    const older=repo.listUsageLog({limit:3,before:page.next!});
    expect(older.next).toBeNull();
    expect(older.rows[0]).toMatchObject({project:'Demo',tools:[['read',1]],firstOutputMs:15,actualModel:'real',usageSource:'difference'});
    expect(older.rows[0]?.usage).toEqual({inputTokens:21,outputTokens:5});
    expect(JSON.stringify(older)).not.toContain('secret');
  } finally {db.close();}
});
