import {fixture,until} from './fixture.mjs'
import {spawn,execFileSync} from 'node:child_process'
import {join,resolve,delimiter} from 'node:path'
import assert from 'node:assert/strict'
const tools=resolve(process.env.ANDROID_TEST_TOOLS)
const f=await fixture({tls:true,zip:process.argv[2]})
try{
  await f.api('/local',{op:'create',home:true,template:f.session.id})
  const {agentId}=await f.api('/sync')
  await f.api('/commands',{id:'android-proof',op:'send',agentId,text:'desktop-before'})
  await until(async()=>(await f.api('/sync')).events.some(e=>e.role==='assistant'))
  const {url}=await f.api('/local',{op:'invite'})
  const store=join(f.root,'teststore')
  execFileSync('keytool',['-importcert','-noprompt','-keystore',store,'-storepass','fixture-only','-alias','fixture','-file',join(f.root,'fixture.pem')])
  const java=spawn('java',['-Djavax.net.ssl.trustStore='+store,'-Djavax.net.ssl.trustStorePassword=fixture-only',
    '-cp',[join(tools,'jvm'),join(tools,'android-json.jar')].join(delimiter),'LinkSmoke'],{stdio:['pipe','inherit','inherit']})
  java.stdin.end(url.replace('mate.test','127.0.0.1')+'\n')
  assert.equal(await new Promise(r=>java.once('exit',r)),0)
  const events=(await f.api('/sync')).events
  assert.equal(events.filter(e=>e.role==='user'&&e.text==='java-native').length,1)
  assert(events.some(e=>e.role==='assistant'&&e.text.includes('java-native')))
  console.log('PASS desktop observed shared Java reply')
}finally{await f.close()}
