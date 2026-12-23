import { expect,it,vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { UsageAccounts } from '../src/plugins/v10-html-native/UsageAccounts';
import { readLog } from '../src/plugins/v10-html-native/UsageCenter';
import { bounds, exportLog, summarize, type Row } from '../src/plugins/v10-html-native/usage-metrics';
import type { DeskApi,DeskApp } from '../src/plugins/v10-html-native/desk-types';
import type { HarnessAccountUsage } from '@harnessmate/protocol';

const row:Row={sessionId:'s',title:'=danger',turnId:'t',runId:'r',instanceId:'a',workspaceId:'w',project:'demo',usageSource:'events',
  startedAt:1000,endedAt:3000,firstOutputMs:500,actualModel:null,driverId:'demo',status:'completed',tools:[],
  usage:{inputTokens:100,outputTokens:10,cachedTokens:60,costUsd:0}};

it('does not double count cache or silently price unknown runs',()=>{
  const rows=[row,{...row,status:'failed' as const,usage:null}];
  expect(summarize(rows)).toMatchObject({reported:1,cost:0,unpriced:1,hit:'60.0%',failed:1,input:100,output:10,speed:'5.0'});
  expect(summarize([{...row,driverId:'claude'}]).hit).toBe('37.5%');
  expect(summarize([{...row,usage:null}])).toMatchObject({reported:0,cache:null,hit:'—',cost:undefined});
  expect(exportLog(rows,true)).toContain("'=danger");
  expect(JSON.parse(exportLog(rows,false))[1].美元).toBeUndefined();
});
it('uses local dates including the last day, and a distinct rolling window',()=>{
  const now=new Date(2026,11,23,18);
  expect(bounds('7 天','','',now).start).toBe(+new Date(2026,11,17));
  expect(bounds('24 小时','','',now).start).toBe(+now-86400000);
  expect(bounds('自定义','2026-12-15','2026-12-16',now).end).toBe(+new Date(2026,11,17));
});
it('reads multiple pages only through the resolved usage instance',async()=>{
  const get=vi.fn().mockResolvedValueOnce({status:'ready',instanceId:'custom'})
    .mockResolvedValueOnce({rows:[row],next:{source:0,before:4},available:true})
    .mockResolvedValueOnce({rows:[],next:null,available:false});
  expect(await readLog({get} as unknown as DeskApi,new AbortController().signal,100)).toEqual({rows:[row],more:false,partial:true});
  expect(get.mock.calls[2]?.[0]).toBe('/api/v1/plugin-instances/custom/routes/log?source=0&before=4');
});
it('masks identity by default and distinguishes unavailable quota from zero consumption',()=>{
  const accounts=[{harnessId:'a',displayName:'Demo',accountLabel:'private@example.com',rateLimits:[{label:'5 小时',usedPercent:0}]},
    {harnessId:'b',displayName:'Local',rateLimits:[]}] as HarnessAccountUsage[];
  const html=renderToStaticMarkup(<UsageAccounts app={{harnesses:[]} as unknown as DeskApp} accounts={accounts} manage={false} reload={()=>{}}/>);
  expect(html).not.toContain('private@example.com');
  expect(html).toContain('剩余 100%');
  expect(html).toContain('引擎未提供额度');
});
