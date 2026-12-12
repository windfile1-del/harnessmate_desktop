import { expect, it } from 'vitest';
import { readApprovalDetailTab, readArchiveReturnState, scopedApprovalDetailTab, writeArchiveReturnState, type ArchiveReturnState } from '../src/plugins/v10-html-native/work-route-state';

it('restores the originating archive tab, typed filter and project/driver choices',()=>{
  const state:ArchiveReturnState={page:'history',filter:'imports',query:'隔离记录 : \n',driver:'codex',workspace:'work:a'};
  expect(readArchiveReturnState(writeArchiveReturnState(state))).toEqual(state);
  expect(readArchiveReturnState('archive-state:{"page":"inbox"}')).toBeNull();
});
it('does not confuse a scoped history detail with a direct inbox approval, preserving session ids verbatim',()=>{
  expect(readApprovalDetailTab(scopedApprovalDetailTab('session:opaque','past'))).toEqual({tab:'past',sessionId:'session:opaque',fromInbox:false});
  expect(readApprovalDetailTab('inbox:session:opaque')).toEqual({tab:'queue',sessionId:'session:opaque',fromInbox:true});
  expect(readApprovalDetailTab('past')).toEqual({tab:'past',fromInbox:false});
});
