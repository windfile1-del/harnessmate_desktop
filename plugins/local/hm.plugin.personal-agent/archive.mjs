import { check, hash, string, terminal } from './store.mjs'

// Append-only historical material. Never feed it to the scheduling queue or
// dispatch archived text. An import can be resumed at any batch boundary.
export function backfill(s,b) {
  const source=string(b.source,128)
  check(s.profile.home && s.profile.agentId===b.agentId,'请先同步当前个人会话',409)
  check(Array.isArray(b.records)&&b.records.length>0&&b.records.length<=100,'每次导入 1 至 100 条')
  let added=0
  for(const item of b.records) {
    const id=string(item.id,180)
    const text=string(item.text,30000)
    const at=item.at
    check(Number.isSafeInteger(at)&&at>0&&at<=Date.now()+300000,'历史记录时间无效')
    check(['message','task'].includes(item.kind),'未知历史记录类型')
    const key='archive-'+hash(JSON.stringify([source,item.kind,id]))
    // Store only the stable local key's digest in the command receipt.
    s.once('archive',{id:key,text,at,state:item.state,role:item.role,result:item.result},()=>{
      if(item.kind==='message') {
        check(['user','assistant'].includes(item.role),'仅支持用户或助理历史消息')
        s.emit({kind:'message',role:item.role,text,source:'archive',at})
      }else{
        check(terminal.includes(item.state),'仅接受结束状态的历史任务')
        s.save({id:key,source:'archive',text,target:s.profile.home,state:item.state,
          due:at,createdAt:at,step:0,repeat:0})
        if(item.result)s.emit({kind:'message',role:'assistant',source:'archive',text:string(item.result,30000),taskId:key,at})
      }
      added++
      return {ok:true}
    })
  }
  return {added,duplicates:b.records.length-added}
}
