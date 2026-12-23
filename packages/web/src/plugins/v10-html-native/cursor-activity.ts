import type { CanonicalEvent } from '@harnessmate/protocol';
import type { LiveTurnActivity } from './RoomProjection';

// Project only short, already-public status text. Never forward raw tool
// arguments, output, command lines, or model-specific reasoning payloads.
export function cursorActivity(events:readonly CanonicalEvent[],sessionId:string,live:LiveTurnActivity) {
  if(live.phase==='waiting')return '等待审批';
  if(live.phase==='tool'){
    const open=new Set(live.activeTools.map(t=>t.toolCallId));
    const event=events.findLast(e=>e.sessionId===sessionId&&e.type==='tool.call.started'&&open.has(String(e.payload.toolCallId)));
    const name=String(event?.payload.toolName??'');
    return /^[\w.-]{1,60}$/.test(name)?'调用 · '+name:'正在调用工具';
  }
  if(live.phase==='thinking'&&live.thinkingText){
    const line=live.thinkingText.replace(/\s+/g,' ').trim().slice(-72);
    return /password|secret|token|bearer|apikey|api[_-]key|密码|密钥|https?:\/\//i.test(line)?'思考中':'思考 · '+line;
  }
  return live.phase==='responding'?'正在回复':'准备中';
}
