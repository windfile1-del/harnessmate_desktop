import {fixture,until} from './fixture.mjs'
import {spawn} from 'node:child_process'
import {join,resolve,delimiter} from 'node:path'
import {createServer,connect} from 'node:net'
import {createInterface} from 'node:readline'
import {once} from 'node:events'
import assert from 'node:assert/strict'

// A loopback TCP relay can cut and restore connectivity without changing the
// host, certificate, app transport or desktop state. TLS terminates on the host.
const tools=resolve(process.env.ROBO_TOOLS)
const f=await fixture({tls:true,zip:process.argv[2]})
const peers=new Set()
let offline=false
const relay=createServer(client=>{
  if(offline){client.destroy();return}
  const server=connect(f.securePort,'127.0.0.1')
  const close=()=>{peers.delete(client);client.destroy();server.destroy()}
  peers.add(client)
  for(const socket of [client,server])socket.on('error',close).on('close',close)
  server.pipe(client).pipe(server)
})
let java
try{
  relay.listen(0,'127.0.0.1')
  await once(relay,'listening')
  await f.api('/local',{op:'create',home:true,template:f.session.id})
  const {agentId}=await f.api('/sync')
  await f.api('/commands',{id:'native-activity',op:'send',agentId,text:'desktop-before'})
  await until(async()=>(await f.api('/sync')).events.some(e=>e.role==='assistant'))
  const {url}=await f.api('/local',{op:'invite'})
  const invite=new URL(url)
  invite.hostname='127.0.0.1'
  invite.port=String(relay.address().port)
  java=spawn('java',['-Xmx1500m','-Djava.io.tmpdir='+tools,'-Drobolectric.offline=true',
    '-Drobolectric.dependency.dir='+join(tools,'sdk'),'-cp',
    [resolve(process.env.ROBO_CLASSES),join(tools,'deps','*'),join(tools,'sdk','*')].join(delimiter),
    'org.junit.runner.JUnitCore','mate.verification.CompanionTest'],
    {stdio:['pipe','pipe','inherit'],timeout:200000})
  const exit=once(java,'exit')
  const lines=createInterface({input:java.stdout})
  java.stdin.write(invite.toString()+'\n')
  let disconnected=false,reconnected=false
  for await(const line of lines) {
    if(line==='OFFLINE'||line==='ONLINE') {
      offline=line==='OFFLINE'
      if(offline){
        disconnected=true
        for(const client of peers)client.destroy()
      } else {
        assert(disconnected)
        const events=(await f.api('/sync')).events
        assert(!events.some(e=>e.text==='queued-offline'))
        reconnected=true
      }
      java.stdin.write('OK '+line+'\n')
    } else console.log(line)
  }
  assert.equal((await exit)[0],0)
  assert(disconnected&&reconnected)
  const snapshot=await f.api('/sync')
  assert.equal(snapshot.agentId,agentId)
  for(const msg of ['native-screen','queued-offline']){
    assert.equal(snapshot.events.filter(e=>e.role==='user'&&e.text===msg).length,1)
    assert.equal(snapshot.events.filter(e=>e.role==='assistant'&&e.text.includes(msg)).length,1)
    assert.equal(f.calls.filter(c=>c.includes('当前用户目标 "'+msg+'"')).length,1)
  }
  assert(snapshot.events.some(e=>e.task?.text==='HOLD'&&e.task.state==='cancelled'))
  assert.equal((await f.api('/local')).links.length,0)
  console.log('PASS same desktop agent, one model dispatch per send, shared replies, cancelled turn and revoked link')
}finally{
  if(java?.exitCode===null)java.kill()
  relay.close()
  for(const client of peers)client.destroy()
  await f.close()
}
