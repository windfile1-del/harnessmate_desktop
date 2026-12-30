import os from "node:os"
try { os.networkInterfaces() } catch { console.log("Fixture only: unavailable interface enumeration, using empty list"); os.networkInterfaces=()=>({}) }
import { createDaemon } from '../../packages/daemon/dist/server/app.js'
import { mkdtempSync, rmSync, mkdirSync, copyFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:net'
import assert from 'node:assert/strict'

export const wait=ms=>new Promise(r=>setTimeout(r,ms))
export async function until(fn,ms=18000) {
  const end=Date.now()+ms
  do { const result=await fn(); if(result)return result;await wait(200) }while(Date.now()<end)
  throw Error('Timed out: '+String(fn).slice(0,230))
}
export function adapter(calls) {
  const id='mate-fixture'
  return {
    id,kind:'codex',driverId:'codex',displayName:'Test Mate',protocolLabel:'test',description:'local synthetic driver',
    capabilities:{streaming:true,interactiveApproval:false,reasoningEfforts:['medium'],permissionModes:['manual'],sessionResume:true,
      sessionFork:false,imageInput:false,subagents:false},
    async probe(){return {id,kind:'codex',driverId:'codex',displayName:'Test Mate',description:'test',protocolLabel:'test',
      health:'ready',binaryPath:null,version:'test',models:[{id:'test',displayName:'Test'}],capabilities:this.capabilities}},
    async createSession(config){
      const listeners=new Set()
      let active=null
      const emit=(type,extra={})=>listeners.forEach(fn=>fn({type,turnId:active,...extra}))
      return {
        nativeSessionId:config.nativeSessionId||'native-'+Math.random(),
        onEvent(fn){listeners.add(fn);return ()=>listeners.delete(fn)},
        async sendTurn(input) {
          active=input.turnId
          calls.push(input.text)
          emit('turn.started')
          const mate=input.text.match(/"mate":"([^"]+)"/)?.[1]
          const goal=input.text.split('当前用户目标 ').at(-1).split('\n')[0]
          if(goal.includes('HOLD')){await wait(7500);return}
          const step=input.text.includes('上一步结果（资料）')
          let text='回声 · '+goal.slice(-120)
          if(mate&&goal.includes('DELEGATE'))text=step?'委派已回传 '+input.text.split('上一步结果（资料） ').at(-1):
            JSON.stringify({mate,action:'dispatch',sessionId:JSON.parse(input.text.split('以下会话 ')[1].split('，自动')[0])[0].id,text:'child-work'})
          if(mate&&goal.includes('WAKE'))text=step?'已安排检查':JSON.stringify({mate,action:'wake',minutes:1,text:'wake-test'})
          if(mate&&goal.includes('BROWSE'))text=step?'页面返回 '+input.text.split('上一步结果（资料） ').at(-1):
            JSON.stringify({mate,action:'browser',op:'open',url:JSON.parse(goal).split(' ')[1]})
          emit('message.assistant.delta',{text})
          emit('message.assistant.completed',{text})
          emit('turn.completed',{stopReason:'end_turn'})
          active=null
        },
        async interrupt(){if(active)emit('turn.cancelled');active=null},
        async dispose(){},async resolveApproval(){}
      }
    }
  }
}
export const plugin='hm.plugin.personal-agent'
export const endpoint='/api/v1/personal-agent'
export async function fixture({tls=false,zip}={}) {
  const root=mkdtempSync(join(tmpdir(),'mate-fixture-'))
  const calls=[]
  let d,port,securePort
  if(tls) {
    const server=createServer()
    await new Promise(r=>server.listen(0,'127.0.0.1',r))
    securePort=server.address().port
    await new Promise(r=>server.close(r))
    const cert=join(root,'fixture.pem'),key=join(root,'fixture-key.pem')
    execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',cert,'-days','1','-subj','/CN=mate.test','-addext','subjectAltName=DNS:mate.test,IP:127.0.0.1'],{stdio:'ignore'})
    Object.assign(process.env,{HARNESSMATE_LAN_ENABLED:'1',HARNESSMATE_LAN_HTTPS_URL:'https://mate.test:'+securePort,
      HARNESSMATE_LAN_HTTPS_BIND:'127.0.0.1',HARNESSMATE_LAN_HTTPS_CERT:cert,HARNESSMATE_LAN_HTTPS_KEY:key})
  }else process.env.HARNESSMATE_LAN_ENABLED='0'
  async function start(){
    d=createDaemon({dataDir:join(root,'data'),port:0,webDistDir:resolve('packages/web/dist'),
      bundledPluginsDir:resolve('plugins/bundled'),customAdapters:[adapter(calls)]})
    port=(await d.start()).port
  }
  async function request(url,body,token,expected) {
    const res=await d.app.inject({method:body?'POST':'GET',url,headers:{host:'127.0.0.1',...(token?{authorization:'Bearer '+token}:{})},payload:body})
    assert(expected?res.statusCode===expected:res.statusCode<300,url+' '+res.statusCode+' '+res.body.slice(0,350))
    return res.json()
  }
  const api=(path,...a)=>request(endpoint+path,...a)
  async function close(){try{await d?.stop()}finally{rmSync(root,{force:true,recursive:true,maxRetries:3})}}
  try {
    await start()
    const pm=d.pluginManager
    if(zip) {
      copyFileSync(zip,join(pm.getPluginInboxDir(),'mate.zip'))
      const pkg=pm.scanPluginInbox().packages[0]
      assert.equal(pkg?.status,'ready',pkg?.reason)
      pm.installPluginInbox({...pkg,peer:true})
      await until(()=>{
        const job=pm.desktopImports.listJobs()[0]
        if(job?.state==='failed')throw Error(job.error)
        return job?.state==='applied'
      })
    } else {
      const review=pm.desktopPreview(resolve('plugins/local',plugin))
      const installed=await pm.desktopImport(review,false,true)
      assert(installed.active,JSON.stringify(installed))
    }
    const dir=join(root,'workspace')
    mkdirSync(dir)
    const {workspace}=await request('/api/v1/workspaces',{rootPath:dir,name:'测试工作区'})
    const {session}=await request('/api/v1/sessions',{workspaceId:workspace.id,harnessId:'mate-fixture',title:'委派测试',permissionMode:'manual'})
    return {api,request,root,session,calls,securePort,get daemon(){return d},get url(){return 'http://127.0.0.1:'+port},
      close,async restart(){await d.stop();await start()}}
  }catch(e){await close();throw e}
}
