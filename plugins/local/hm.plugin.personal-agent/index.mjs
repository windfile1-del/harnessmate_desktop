import { backfill } from './archive.mjs'
import { qrcode } from './qr.mjs'
import { readFileSync } from 'node:fs'
import { randomBytes, randomUUID } from 'node:crypto'
import { check, hash, repository, string, terminal } from './store.mjs'
import { Engine, allowed, call, identity } from './engine.mjs'
import { Browser, origin } from './browser.mjs'

const prefix='/api/v1/personal-agent'
const cookie='__Secure-hm-personal'
const token=()=>randomBytes(32).toString('base64url')
const cleanSession=s=>s&&({id:s.id,title:s.title,harnessId:s.harnessId})
function onPhone(req) {
  check(req.socket.encrypted && (!req.headers.origin || req.headers.origin==='https://'+req.headers.host) &&
    (!req.headers['sec-fetch-site'] || ['same-origin','none'].includes(req.headers['sec-fetch-site'])), '请从可信 HTTPS 地址访问',403)
}
function who(req,db) {
  if(req.principal?.kind==='local')return 'desktop'
  if(req.principal?.kind==='device') {
    const id=req.principal.principalId
    check(id && db.read(s=>s.profile.devices.includes(id)),'请在桌面授权此已配对设备',403)
    return 'device:'+id
  }
  onPhone(req)
  const raw=req.headers['x-mate-link'] || (req.headers.cookie||'').split(/;\s*/).find(c=>c.startsWith(cookie+'='))?.slice(cookie.length+1)
  const link=raw && db.read(s=>s.tx.get('SELECT id FROM pa_links WHERE digest=? AND expiry>?',[hash(raw),Date.now()]))
  check(link,'需要重新扫码配对',401)
  return 'web:'+link.id
}

export function apply(ctx) {
  check(ctx.db && ctx.http,'请从桌面端以「信任并接入」安装')
  const db=repository(ctx.db)
  const browser=new Browser()
  const engine=new Engine(ctx,db,browser)
  let invitation=null, hud=null
  const remote=()=>call(ctx,'remote.access.v1','getStatus').catch(()=>null)
  const windows=()=>ctx.get('interaction.windows.v1')
  const release=()=>{
    if(!hud)return
    clearInterval(hud.timer)
    try{hud.api.disconnect(hud.token)}catch{}
    hud=null
  }
  const route=(method,path,auth,handler)=>ctx.http.registerRoute(method,prefix+path,async(req,res)=>{
    res.header('cache-control','no-store').header('x-content-type-options','nosniff').header('referrer-policy','no-referrer')
    try {
      if(method==='POST') {
        check(req.headers['content-type']?.split(';')[0]==='application/json','需要 JSON',415)
        check(req.body && typeof req.body==='object' && !Array.isArray(req.body) && JSON.stringify(req.body).length<64000,'请求无效或过大')
      }
      return await handler(req,res)
    }catch(e) {
      return res.code(e.status||400).send({error:String(e.message||e).slice(0,600)})
    }
  },{auth})

  route('GET','/local','local',async()=>{
    const [sessions,info]=await Promise.all([engine.catalog(),remote()])
    const home=db.read(s=>s.profile.home)
    const status=home && windows()?.windowStatus(home.id)
    return db.read(s=>({
      profile:s.profile,sessions,error:engine.lastError,
      remoteUrl:info?.remoteUrl,devices:(info?.pairedDevices||[]).filter(d=>!d.revokedAt).map(d=>({id:d.id,name:d.deviceName})),
      links:s.tx.query('SELECT id,label,expiry FROM pa_links WHERE expiry>?',[Date.now()]),
      browser:Boolean(browser.child),windows:process.platform==='win32' && !!windows(),
      windowReady:!!status?.ready,windowConnected:!!hud
    }))
  })
  // Only the local trusted page can select a workspace, share another session,
  // issue invitations or extend the set of allowed browser sites.
  let creating=false
  route('POST','/local','local',async req=>{
    const b=req.body,p=db.read(s=>s.profile)
    switch(b.op) {
      case 'create': {
        check(typeof b.home==='boolean' && !creating && (!b.home||!p.home),'正在创建或已绑定',409)
        creating=true
        try {
          const session=await engine.create(string(b.template,180),b.home?'Mate · 个人 Agent':b.title)
          if(b.home) db.write(s=>{
            s.configure({home:session})
            s.message('system','已建立个人会话 · '+session.title)
          })
          return {session}
        } finally {creating=false}
      }
      case 'inspect': {
        const target=allowed(p,string(b.sessionId,180))
        check(target,'未授权的目标',403)
        const session=await engine.validate(target)
        const {active}=await engine.runtime('getTurnStatus',{sessionId:target.id})
        return {sessionId:target.id,status:session.status,pending:session.pendingApprovalCount,turnId:active?.turnId}
      }
      case 'interrupt': {
        const target=allowed(p,string(b.sessionId,180))
        check(target,'未授权的目标',403)
        await engine.validate(target)
        const {active}=await engine.runtime('getTurnStatus',{sessionId:target.id})
        check(active && active.turnId===b.turnId,'原轮次已结束，请刷新',409)
        const receipt=await engine.runtime('interrupt',{sessionId:target.id,reason:'desktop-user'})
        db.write(s=>s.message('system','已向 '+target.title+' 请求停止当前轮次'))
        return receipt
      }
      case 'configure': {
        const [catalog,info]=await Promise.all([engine.catalog(),remote()])
        check(Array.isArray(b.targets) && b.targets.length<=32 && Array.isArray(b.devices) && Array.isArray(b.origins) && b.origins.length<=20,'设置无效')
        const targets=[...new Set(b.targets)].map(id=>{
          const t=catalog.find(s=>s.id===id && id!==p.home?.id)
          check(t,'目标会话已不可用')
          return identity(t)
        })
        const devices=b.devices.filter(id=>info?.pairedDevices.some(d=>d.id===id&&!d.revokedAt))
        const origins=[...new Set(b.origins.map(origin))]
        const memory=b.memory?string(b.memory,4000):''
        db.write(s=>{
          check(s.profile.version===b.version,'设置已变化，请刷新后重试',409)
          s.configure({targets,devices,origins,memory,autoWake:b.autoWake===true,allowHistory:b.allowHistory===true})
          if(!s.profile.autoWake)for(const j of s.jobs()){
            if(j.wakeDepth>0 && ['scheduled','queued'].includes(j.state))engine.cancel(s,j)
          }
        })
        if(JSON.stringify(origins)!==JSON.stringify(p.origins))browser.close()
        break
      }
      case 'pause':
        db.write(s=>s.configure({paused:b.value===true}))
        if(b.value){browser.close();release()}
        break
      case 'window': {
        check(p.home && !p.paused && process.platform==='win32' && windows(),'请先在 Windows 中启用电脑操作并创建个人会话')
        release()
        const api=windows(),{token}=api.connect(p.home.id)
        const timer=setInterval(()=>{
          try{api.poll(token)}catch{release()}
        },2000)
        timer.unref()
        hud={token,api,timer}
        break
      }
      case 'release':release();break
      case 'open':
        check(!p.paused && p.home,'请先启用个人 Agent')
        return {snapshot:await browser.act({op:'open',url:b.url},p.origins)}
      case 'close':browser.close();break
      case 'invite': {
        const info=await remote()
        check(p.home && info?.remoteUrl?.startsWith('https://'),'请先创建个人会话，并在移动配对启用可信 HTTPS')
        const code=token()
        invitation={digest:hash(code),expiry:Date.now()+120000}
        const fingerprint=String(info.tlsFingerprint256||'').replaceAll(':','').toLowerCase()
        check(/^[a-f0-9]{64}$/.test(fingerprint),'无法获取桌面证书指纹')
        const url=new URL(prefix+'/phone',info.remoteUrl).href+'#'+code+'.'+fingerprint
        const qr=qrcode(0,'M')
        qr.addData(url)
        qr.make()
        const cells=Array.from({length:qr.getModuleCount()},(_,r)=>Array.from({length:qr.getModuleCount()},(_,c)=>qr.isDark(r,c)))
        return {url,cells,fingerprint,expiry:invitation.expiry}
      }
      case 'revoke':
        invitation=null
        db.write(s=>s.tx.run('DELETE FROM pa_links WHERE id=?',[string(b.link,100)]))
        break
      default:throw Error('未知操作')
    }
    engine.tick()
    return {ok:true}
  })

  route('POST','/history','authenticated',req=>{
    const actor=who(req,db)
    return db.write(s=>{
      check(actor==='desktop'||(actor.startsWith('device:')&&s.profile.allowHistory),'尚未授权导入历史',403)
      return backfill(s,req.body)
    })
  })
  function sync(req) {
    const actor=who(req,db)
    const after=Number(req.query?.after||0)
    check(Number.isSafeInteger(after)&&after>=0,'无效游标')
    return db.read(s=>{
      const p=s.profile
      return {protocol:1,client:actor,agentId:p.agentId,home:cleanSession(p.home),
        targets:p.targets.map(cleanSession),paused:p.paused,version:p.version,...s.feed(after)}
    })
  }
  function command(req) {
    const actor=who(req,db),b=req.body
    const receipt=db.write(s=>{
      const p=s.profile
      check(p.home && p.agentId===b.agentId,'个人会话已变化，请同步',409)
      return s.once(actor,b,()=>{
        if(b.op==='send') {
          const target=allowed(p,b.sessionId||p.home.id)
          check(target,'此会话未授权',403)
          const due=b.due??Date.now(),repeat=b.repeat??0
          check(Number.isSafeInteger(due)&&due>0&&due<=Date.now()+366*86400000,'请设置一年内的时间')
          check(repeat===0||(Number.isSafeInteger(repeat)&&repeat>=300000&&repeat<=366*86400000),'重复间隔至少 5 分钟')
          const j=s.enqueue({target,text:string(b.text),due,repeat,source:actor==='desktop'?'desktop':'phone'})
          return {taskId:j.id}
        }
        if(b.op==='cancel') {
          const j=s.job(string(b.taskId,80))
          check(j && !terminal.includes(j.state),'任务已结束或不存在',409)
          engine.cancel(s,j)
          return {taskId:j.id}
        }
        throw Error('未知指令')
      })
    })
    engine.tick()
    return receipt
  }
  for(const [path,auth] of [['','authenticated'],['/web','public']]) {
    route('GET',path+'/sync',auth,sync)
    route('POST',path+'/commands',auth,command)
  }
  // Browser tickets are single-use and scoped to this plugin. They never
  // authenticate with the host registry or receive a desktop/paired bearer.
  const cookieOptions='; Path='+prefix+'/web; Secure; HttpOnly; SameSite=Strict; Max-Age='
  route('POST','/web/link','public',(req,res)=>{
    onPhone(req)
    check(invitation && Date.now()<invitation.expiry && hash(string(req.body.code,80))===invitation.digest,'邀请过期或已使用',401)
    const id=randomUUID(),raw=token()
    const android=req.body.client==='android' && !req.headers.origin && !req.headers['sec-fetch-site']
    db.write(s=>{
      s.tx.run('DELETE FROM pa_links WHERE expiry<=?',[Date.now()])
      s.tx.run('INSERT INTO pa_links VALUES(?,?,?,?)',[id,hash(raw),(android?'Android ':'手机网页 ')+id.slice(0,6),Date.now()+30*86400000])
    })
    invitation=null
    if(android)return {id,linkToken:raw}
    res.header('set-cookie',cookie+'='+raw+cookieOptions+2592000)
    return {id}
  })
  route('POST','/web/logout','public',(req,res)=>{
    const id=who(req,db).slice(4)
    db.write(s=>s.tx.run('DELETE FROM pa_links WHERE id=?',[id]))
    res.header('set-cookie',cookie+'='+cookieOptions+'0')
    return {ok:true}
  })
  route('GET','/phone','public',(req,res)=>{
    check(req.socket.encrypted,'需要 HTTPS',403)
    res.header('content-security-policy',"default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
    return res.type('text/html').send('<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>Mate · 个人 Agent</title><body style="margin:0"><main id="mate"></main><script type="module" src="'+prefix+'/phone.mjs"></script></body></html>')
  })
  route('GET','/phone.mjs','public',(_req,res)=>res.type('text/javascript')
    .send(readFileSync(new URL('./ui/module.mjs',import.meta.url),'utf8')+'\nmount({container:document.getElementById("mate")});'))
  ctx.effect(()=>{
    const stop=engine.start()
    return ()=>{invitation=null;release();stop()}
  })
}
