import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { fixture, until, wait, endpoint } from './fixture.mjs'
import { createServer } from 'node:http'
import { Browser } from '../../plugins/local/hm.plugin.personal-agent/browser.mjs'
const f=await fixture({tls:true,zip:process.argv[2]})
const {api,session}=f
const site=createServer((req,res)=>{
  res.setHeader('Content-Type','text/html;charset=utf-8')
  res.end(`<title>Isolated fixture</title><input><button onclick="document.querySelector('p').textContent=document.querySelector('input').value">提交</button><p>ready</p>`)
})
const b=new Browser()
try {
  console.log('PASS installer '+(process.argv[2]?'zip inbox':'directory'))
  const {session:home}=await api('/local',{op:'create',template:session.id,home:true})
  assert.notEqual(home.id,session.id)
  await api('/local',{op:'create',template:session.id,home:true},null,409)
  const {agentId}=await api('/sync')
  const code=f.daemon.auth.generatePairingCode().code
  const {token,device}=f.daemon.auth.exchangePairingCode(code,'Fixture','android')
  await api('/sync',null,token,403)
  await api('/local',null,token,403)
  await api('/sync',null,'invalid',401)
  const {profile,remoteUrl}=await api('/local')
  assert(remoteUrl)
  await new Promise(r=>site.listen(0,'127.0.0.1',r))
  const url='http://127.0.0.1:'+site.address().port
  const cfg={op:'configure',targets:[session.id],devices:[device.id],origins:[url],memory:'synthetic memory',autoWake:true,version:profile.version}
  await api('/local',cfg)
  await api('/local',cfg,null,409)
  assert.equal((await api('/sync',null,token)).home.id,home.id)
  console.log('PASS native bearer opt-in, wrong token, version conflict and local-only admin')
  const send=(text,extra={})=>({op:'send',agentId,text,id:randomUUID(),...extra})
  const post=(body,key)=>api('/commands',body,key)
  const feed=async()=>{
    let cursor=0,all=[]
    while(true){
      const p=await api('/sync?after='+cursor)
      all=all.concat(p.events)
      if(!p.more)return all
      cursor=p.cursor
    }
  }
  const task=async id=>(await feed()).filter(e=>e.task?.id===id).at(-1)?.task
  const state=(id,expected)=>until(async()=>{
    const j=await task(id)
    if(j.state===expected)return j
    if(['uncertain','failed','cancelled','done'].includes(j.state))throw Error(JSON.stringify((await feed()).slice(-2)))
  },30000)
  const msg=send('phone-first')
  await api('/commands',{...msg,sessionId:'not-authorized'},token,403)
  const [a,a2]=await Promise.all([post(msg,token),post(msg,token)])
  assert.deepEqual(a,a2)
  assert.deepEqual(await post(Object.fromEntries(Object.entries(msg).reverse()),token),a)
  await api('/commands',{...msg,text:'different'},token,409)
  await state(a.taskId,'done')
  assert.equal(f.calls.length,1)
  assert(f.calls[0].includes('synthetic memory'))
  const cursor=(await api('/sync')).cursor
  await state((await post(send('desktop-second'))).taskId,'done')
  const page=await api('/sync?after='+cursor,null,token)
  assert.equal(page.events.filter(e=>e.role==='assistant').length,1)
  assert(page.events.some(e=>e.text?.includes('desktop-second')))
  assert(f.calls.at(-1).includes('phone-first'))
  console.log('PASS one native session, one dispatch after duplicate commands, two-way replay + context')
  const hold=await post(send('HOLD'))
  await state(hold.taskId,'running')
  const next=await post(send('queued-after-stop'),token)
  await post({agentId,op:'cancel',taskId:hold.taskId,id:randomUUID()},token)
  await state(hold.taskId,'cancelled')
  await state(next.taskId,'done')
  console.log('PASS stop by task on phone + next queued turn')
  const child=await post(send('DELEGATE'))
  await state(child.taskId,'done')
  assert((await feed()).some(e=>e.text?.includes('委派已回传')&&e.text.includes('child-work')))
  console.log('PASS model action, real second session dispatch, result returned to parent')
  const wake=await post(send('WAKE'))
  const scheduled=await state(wake.taskId,'done')
  assert.equal((await task(scheduled.wakeId)).state,'scheduled')
  console.log('PASS model wake scheduled for one minute')
  if(process.env.HM_AGENT_BROWSER) {
    await assert.rejects(b.act({op:'open',url:'file:///etc/invalid'},[url]))
    await assert.rejects(b.act({op:'open',url:'https://example.invalid'},[url]))
    assert.match(await b.act({op:'open',url},[url]),/Isolated fixture/)
    await b.act({op:'type',index:0,text:'bound-profile'},[url])
    assert.match(await b.act({op:'click',index:1},[url]),/bound-profile/)
    b.close()
    const run=await post(send('BROWSE '+url))
    await state(run.taskId,'done')
    assert((await feed()).some(e=>e.role==='assistant'&&e.text.includes('Isolated fixture')))
    console.log('PASS real Chromium isolated pipe, URL filtering, read/type/click + model-driven read')
  }
  await api('/local',{op:'pause',value:true})
  const due=await post(send('restart-deadline',{due:Date.now()+700,repeat:300000}),token)
  await wait(900)
  assert.equal((await task(due.taskId)).state,'scheduled')
  await f.restart()
  assert.equal((await api('/sync',null,token)).agentId,agentId)
  assert.deepEqual(await post(msg,token),a)
  await api('/local',{op:'pause',value:false})
  await state(due.taskId,'done')
  const after=await feed()
  const repeated=after.find(e=>e.task?.id!==due.taskId&&e.task?.text==='restart-deadline')
  assert(repeated)
  assert.equal(f.calls.filter(t=>t.includes('当前用户目标 "restart-deadline"')).length,1)
  await post({agentId,op:'cancel',taskId:repeated.task.id,id:randomUUID()})
  console.log('PASS paused overdue repeat, cold restart, durable identity, no duplicate execution')
  const rt=f.daemon.pluginManager.host.get('session.runtime.v1')
  const native=await rt.sendTurn({sessionId:home.id,text:'native-user',requestId:randomUUID()})
  assert(native.ok)
  await until(async()=>(await feed()).some(e=>e.source==='harness' && e.role==='assistant'&&e.text.includes('native-user')))
  const record={kind:'message',role:'user',id:'historic-1',text:'旧消息',at:Date.now()-30000}
  const archive={agentId,source:'synthetic-mate',records:[record,{kind:'task',state:'done',id:'historic-2',text:'旧任务',result:'旧结果',at:record.at+1000}]}
  await api('/history',archive,token,403)
  await api('/local',{...cfg,allowHistory:true,version:(await api('/local')).profile.version})
  const count=f.calls.length
  assert.equal((await api('/history',archive,token)).added,2)
  assert.equal((await api('/history',archive,token)).duplicates,2)
  await api('/history',{...archive,records:[{...record,text:'changed'}]},token,409)
  await api('/history',{...archive,records:[{...archive.records[1],id:'new',state:'running'}]},token,400)
  const many=Array.from({length:45},(_,i)=>({...record,id:'old-'+i,text:'archive '+i}))
  assert.equal((await api('/history',{...archive,records:many},token)).added,45)
  const historic=await feed()
  assert(historic.length>100 && historic.some(e=>e.text==='旧结果'))
  assert.equal(f.calls.length,count)
  console.log('PASS explicit native backfill, historical jobs never run, dedup, conflict, paged replay')
  const target=session.id
  const held=await rt.sendTurn({sessionId:target,text:'hold-external',requestId:randomUUID()})
  assert(held.ok)
  await until(async()=>!(await api('/local',{op:'inspect',sessionId:target})).turnId)
  await api('/local',{op:'interrupt',sessionId:target,turnId:held.value.turnId},null,409)
  console.log('PASS stale external stop refused')
  f.daemon.auth.revokeDevice(device.id)
  await api('/sync',null,token,401)
  console.log('PASS native desktop conversation mirrored and revoked device rejected')
  await until(async()=>(await task(scheduled.wakeId)).state==='done',80000)
  assert.equal(f.calls.filter(t=>t.includes('当前用户目标 "wake-test"')).length,1)
  console.log('PASS real one-minute autonomous wake persisted across daemon restart')
  const events=await feed()
  assert.deepEqual(events.map(e=>e.seq),events.map((_,i)=>i+1))
  console.log('PASS sequence consistency',events.length)
} finally {
  b.close()
  site.close()
  await f.close()
}
