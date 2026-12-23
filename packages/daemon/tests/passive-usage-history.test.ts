import { expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { KernelDatabase } from '../src/db/kernel-db.js';
import { SessionDataRepository } from '../src/plugins/session-data-default/repository.js';
import { UsageService } from '../src/core/usage-service.js';
import { localUsageDay } from '../src/core/usage-day.js';
import { decodeAgyGeneration, readAgyGenerations } from '../src/harnesses/agy/agy-local-generations.js';
import type { UsageHistoryHint } from '@harnessmate/plugin-api';

function uint(n:number): number[] {
  return n < 128 ? [n] : [(n%128)+128,...uint(Math.floor(n/128))];
}
const message=(key:number,bytes:number[])=>[key*8+2,...uint(bytes.length),...bytes];
function generation(ms:number, cache=900) {
  return Buffer.from([...message(1,[8,...uint(Math.floor(ms/1000))]),
    ...message(9,[8,1,16,100,24,30,40,...uint(cache),72,10,80,20])]);
}

it('only reconciles corroborated local generations in the correct profile, run and calendar day',async()=>{
  const parent=process.env.HARNESSMATE_TEST_TMP || path.resolve(import.meta.dirname,'../../../data/test-tmp');
  fs.mkdirSync(parent,{recursive:true});
  const root=fs.mkdtempSync(path.join(parent,'local-usage-'));
  const db=new KernelDatabase(':memory:');
  const id=randomUUID(),start=new Date().setHours(0,0,0,0);
  try {
    fs.mkdirSync(path.join(root,'conversations'));
    const native=new DatabaseSync(path.join(root,'conversations',id+'.db'));
    native.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY,step_type INTEGER, metadata BLOB)');
    const insert=native.prepare('INSERT INTO steps(step_type,metadata) VALUES(?,?)');
    insert.run(15,generation(start+1000));
    insert.run(15,generation(start-1000));
    insert.run(15,generation(start+1500,800));
    insert.run(132,generation(start+1000));
    insert.run(15,Buffer.from([0xff]));
    native.close();
    expect(decodeAgyGeneration(generation(start).subarray(0,7))).toBeNull();
    expect(readAgyGenerations(root,'../'+id)).toEqual([]);
    const repo=new SessionDataRepository(db.createScopedSqlResource(()=>{}));
    repo.ensureMigrated();
    const sql=db.getDatabaseSync();
    sql.exec(`
      INSERT INTO workspaces(id,name,root_path,is_git_repo,created_at) VALUES('w','Demo','D:/demo',0,1);
      INSERT INTO sessions(id,title,workspace_id,harness_id,harness_kind,cwd,status,permission_mode,last_seq,created_at,updated_at,usage_json)
        VALUES('s','Title','w','a','agy','D:/demo','idle','default',0,1,1,'{"inputTokens":5000,"outputTokens":5}');
      INSERT INTO session_harness_bindings(session_id,harness_id,harness_kind,native_session_id,synced_up_to_seq,updated_at)
        VALUES('s','a','agy','${id}',0,1);
    `);
    repo.startSessionRun({runId:'run',sessionId:'s',turnId:'t',instanceId:'a',driverId:'agy',status:'completed',startedAt:start,endedAt:start+5000});
    const add=sql.prepare("INSERT INTO session_events VALUES ('s',?,'usage.updated',?,?,?)");
    add.run(1,null,JSON.stringify({harnessId:'other',usage:{inputTokens:5000,outputTokens:5}}),start-1);
    add.run(2,null,JSON.stringify({harnessId:'a',usage:null}),start);
    for (const seq of [3,4]) add.run(seq,'t',JSON.stringify({harnessId:'a',usage:{inputTokens:0,outputTokens:0,contextTokens:1030}}),start+2000);
    add.run(5,null,JSON.stringify({harnessId:'other',usage:null}),start+6000);
    add.run(6,null,JSON.stringify({harnessId:'other',usage:{inputTokens:90,outputTokens:10}}),start+7000);
    const data={
      readUsageReport: async()=>{
        const hints:UsageHistoryHint[]=[];
        const aggregates=[...repo.getUsageAggregatesByInstance(hints).values()].map(a=>({...a,dailyBuckets:a.dailyUsage}));
        return {ok:true,value:{aggregates,hints}};
      },
      listUsageLog: async()=>({ok:true,value:repo.listUsageLog({limit:5})}),
    };
    const adapter={id:'a',kind:'agy',displayName:'Test',readLocalGenerations:(key:string)=>readAgyGenerations(root,key)};
    const registry={get:(k:string)=>k==='a'?adapter:undefined,getInstanceConfig:()=>undefined};
    const usage=new UsageService(null,registry as never,{getSessionDataServices:()=>[data as never]});
    const report=await usage.readLocalUsage();
    const a=report.aggregates.find(r=>r.instanceId==='a')!;
    expect(a.dailyBuckets).toEqual([{date:localUsageDay(start),inputTokens:1000,outputTokens:30,cachedTokens:900,costUsd:0}]);
    expect(report.aggregates.find(r=>r.instanceId==='other')?.dailyBuckets.map(b=>b.inputTokens)).toEqual([5000,90]);
    const log=await usage.readLog(0);
    expect(log.rows[0]).toMatchObject({usageSource:'local-history',usage:{inputTokens:1000,outputTokens:30,cachedTokens:900}});
    expect(JSON.stringify(log)).not.toContain(id);
    expect(JSON.stringify(report)).not.toContain(id);
    usage.dispose();
  } finally {
    db.close();
    fs.rmSync(root,{recursive:true,force:true,maxRetries:4});
  }
});

it('returns local and fast account information without dropping a late probe or launching it twice',async()=>{
  vi.useFakeTimers();
  let complete!: (result:unknown)=>void;
  const result={loggedIn:true,accountLabel:'mock',planType:null,authMethod:null,rateLimits:[]};
  const slow={id:'slow',kind:'slow',displayName:'Slow',readUsageLimits:vi.fn(()=>new Promise(resolve=>{complete=resolve;}))};
  const fast={id:'fast',kind:'fast',displayName:'Fast',readUsageLimits:vi.fn(async()=>result)};
  const registry={get:(id:string)=>id==='slow'?slow:fast,getInstanceConfig:()=>undefined,listAdapters:()=>[slow,fast]};
  const service=new UsageService(null,registry as never);
  try {
    await service.collectAccountUsage({localOnly:true});
    expect(slow.readUsageLimits).not.toHaveBeenCalled();
    const first=service.collectAccountUsage({preview:true});
    await vi.advanceTimersByTimeAsync(1300);
    expect(await first).toMatchObject([{pending:true},{loggedIn:true}]);
    const second=service.collectAccountUsage();
    complete(result);
    expect(await second).toMatchObject([{loggedIn:true},{loggedIn:true}]);
    expect(slow.readUsageLimits).toHaveBeenCalledTimes(1);
    expect(fast.readUsageLimits).toHaveBeenCalledTimes(1);
  } finally {
    service.dispose();
    vi.useRealTimers();
  }
});
