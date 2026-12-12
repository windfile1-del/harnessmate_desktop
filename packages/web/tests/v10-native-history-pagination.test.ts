import type { HistorySummary } from '@harnessmate/plugin-api';
import { describe, expect, it } from 'vitest';
import { combineHistoryPages, historyRefKey } from '../src/plugins/v10-html-native/history-discovery';

function row(id:string,sourceId='codex_cli',sourceInstanceId='codex-source'):HistorySummary {
  return {title:id,harnessKind:'codex',updatedAt:1,ref:{nativeSessionId:id,sourceId,sourceInstanceId}};
}
describe('V10 native history cursors',()=>{
  it('appends an opaque next page by full reference, updating duplicates without losing distinct sources',()=>{
    const a=row('same'), b=row('same','codex_desktop'), c=row('new');
    const output=combineHistoryPages({sessions:[a,b],nextCursor:'opaque-page'}, {sessions:[{...a,title:'new title'},c],nextCursor:null},'opaque-page');
    expect(output.sessions.map(i=>i.title)).toEqual(['new title','same','new']);
    expect(historyRefKey(a.ref)).not.toEqual(historyRefKey(b.ref));
    expect(output.nextCursor).toBeNull();
  });
  it('does not present an infinite load-more button for a repeated provider cursor',()=>{
    const page={sessions:[row('example')],nextCursor:'same-cursor'};
    expect(combineHistoryPages(page,page,'same-cursor').nextCursor).toBeNull();
    expect(combineHistoryPages(null,page).nextCursor).toBe('same-cursor');
  });
});
