import type { HarnessInfo } from '@harnessmate/protocol';
import { describe, expect, it } from 'vitest';
import { agyHarnessKey, agyPlanTarget } from '../src/plugins/v10-html-native/ToolsPages';

const base={id:'agy-west',kind:'agy',providerInstanceId:'provider-west',health:'ready',
  models:[{id:'west-model',displayName:'West Catalog'}]} as HarnessInfo;
describe('V10 local AGY workbench account preparation',()=>{
  it('distinguishes identical logical harness IDs from different provider instances',()=>{
    expect(agyHarnessKey(base)).not.toBe(agyHarnessKey({...base,providerInstanceId:'provider-east'}));
  });
  it('requires the targeted provider and its current real model catalog',()=>{
    expect(agyPlanTarget(base,'west-model')).toEqual({harnessId:'agy-west',driverProviderInstanceId:'provider-west',model:'west-model'});
    expect(agyPlanTarget(base,'')).toEqual({harnessId:'agy-west',driverProviderInstanceId:'provider-west',model:null});
    expect(agyPlanTarget(base,'previous-account-model')).toBeNull();
    expect(agyPlanTarget({...base,health:'unauthenticated'},'west-model')).toBeNull();
    expect(agyPlanTarget({...base,kind:'claude'},'west-model')).toBeNull();
  });
});
