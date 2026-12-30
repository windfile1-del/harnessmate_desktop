const css=`
:host{display:block;min-width:0;height:100%;color-scheme:light;--bg:#f7f8fa;--paper:#fff;--ink:#162639;--dim:#5b697d;--line:#dfe4ea;--accent:#125ecb;--wash:#e5efff;--ok:#067459;--bad:#ba3838}
:host([dark]){color-scheme:dark;--bg:#101722;--paper:#1a2432;--ink:#e9edf5;--dim:#a2b2c8;--line:#344257;--accent:#91bcff;--wash:#213d64;--ok:#70dbbd;--bad:#ff9696}
*{box-sizing:border-box} .app{height:100%;min-height:360px;display:flex;flex-direction:column;background:var(--bg);color:var(--ink);font:14px/1.6 -apple-system,BlinkMacSystemFont,'Segoe UI','Microsoft YaHei',sans-serif;overflow:hidden;container-type:inline-size;text-align:left;letter-spacing:normal}
.mobile{height:100dvh;min-height:0;padding-top:env(safe-area-inset-top);padding-bottom:env(safe-area-inset-bottom)}
header,nav,.row{display:flex;align-items:center;gap:9px;flex-wrap:wrap}header,nav{padding:12px max(16px,4%);background:var(--paper);border-bottom:1px solid var(--line)}
header .brand{display:grid;place-items:center;width:34px;height:34px;border-radius:12px;background:#195fc6;color:white;font:700 20px Georgia} header b{font-size:17px}
.spacer{flex:1} nav{padding-block:5px;gap:3px}nav button{border:0;color:var(--dim);background:none}nav button[aria-selected=true]{background:var(--wash);color:var(--accent);font-weight:650}
button,input,textarea,select{font:inherit;color:inherit;border-radius:10px;border:1px solid var(--line);background:var(--paper);padding:7px 12px;min-width:0;max-width:100%}
button{cursor:pointer;font-weight:540}button:hover{background:var(--wash)}button:disabled{opacity:.5;cursor:default}button.primary{background:#165dc8;color:white;border-color:transparent}button.primary:hover{background:#144f9d}
button.bad,.bad{color:var(--bad)}button:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
small,.hint{font-size:12px;color:var(--dim)}.ok{color:var(--ok)}#notice{padding:8px 4%;background:var(--wash);overflow-wrap:anywhere;max-height:110px;overflow:auto}
#body{overflow:auto;flex:1;overscroll-behavior:contain;padding:16px clamp(14px,4%,44px);scrollbar-gutter:stable}
#feed,#compose{margin:auto;max-width:820px}article{margin:0 0 18px;overflow-wrap:anywhere}
p{margin:6px 0 12px;overflow-wrap:anywhere}h2{font-size:19px;margin:0 0 10px}h3{font-size:15px;margin:0 0 9px}
.card{padding:17px 19px;border:1px solid var(--line);border-radius:14px;background:var(--paper);margin-bottom:14px}
.center{max-width:520px;margin:6vh auto 0} .label{color:var(--dim);font-size:12px;display:block;margin:0 0 5px}
.bubble{white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.8}.user{text-align:right}.user .bubble{display:inline-block;text-align:left;padding:9px 14px;max-width:90%;background:var(--wash);border-radius:16px 16px 3px 16px}
.system{font-size:13px;border-left:2px solid var(--line);padding-left:12px;color:var(--dim)}.assistant .label{color:var(--accent);font-weight:600}
#box{padding:10px 4% 16px;border-top:1px solid var(--line);background:var(--paper)}
#compose{border:1px solid var(--line);border-radius:15px;padding:10px;box-shadow:0 3px 14px #10193408}#compose:focus-within{border-color:var(--accent)}
#text{width:100%;border:0;outline:none;padding:2px 6px;resize:vertical;min-height:54px;max-height:24vh;display:block}
#send{margin-left:auto}#target{max-width:52%;text-overflow:ellipsis}.wide{width:100%}#run:not(:empty){display:flex;align-items:center;gap:8px;margin:0 auto 10px;max-width:820px}
#run span{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}label{display:block;margin:9px 0}
input[type=checkbox]{accent-color:var(--accent);margin:0 8px 0 0}
[hidden]{display:none!important}canvas{display:block;margin:8px auto;max-width:100%}
.tag{border-radius:6px;background:var(--wash);padding:2px 7px;color:var(--accent);font-size:12px}
#search{width:140px;margin-left:auto;padding:6px 9px}.muted{color:var(--dim)}
@container(max-width:500px){header{padding:10px 13px}nav{padding:5px 9px}button,select{padding:7px 10px;font-size:13px}input,textarea{font-size:16px}#search{width:96px;font-size:13px}#body{padding:13px}.card{padding:14px}#box{padding:9px}#text{min-height:46px}.row{gap:6px}}
`
const labels={queued:'排队中',scheduled:'等待唤醒',dispatching:'派发中',running:'执行中',tool:'正在调用工具',acting:'浏览器操作中',stopping:'正在停止',waiting:'等待委派结果',done:'已完成',failed:'失败',cancelled:'已取消',uncertain:'需核对'}
const live=j=>!['done','failed','uncertain','cancelled'].includes(j.state)
const date=t=>new Date(t).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false})
const apiPrefix='/api/v1/personal-agent'
export function mount({container,bridge}) {
  const phone=!bridge
  const host=document.createElement('div')
  container.replaceChildren(host)
  const root=host.attachShadow({mode:'open'})
  if(bridge?.theme==='dark'||phone&&matchMedia('(prefers-color-scheme: dark)').matches)host.setAttribute('dark','')
  root.innerHTML=`<style>${css}</style><div class="app ${phone?'mobile':''}">
    <header><div class="brand">M</div><div><b>Mate</b> <small id="status">正在同步</small></div><div class="spacer"></div><div id="control" class="row"></div></header>
    <nav><button data-tab="chat">对话</button><button data-tab="jobs">任务</button><button data-tab="settings">管理</button><input id="search" type="search" placeholder="搜索记录" aria-label="搜索记录"></nav>
    <div id="notice" role="status" hidden></div>
    <section id="body"><div id="feed"></div></section>
    <footer id="box" hidden><div id="run"></div><div id="compose">
    <textarea id="text" aria-label="发消息给 Mate" maxlength="16000" rows="2" placeholder="发消息给 Mate…"></textarea>
    <div class="row" id="schedule" hidden><input aria-label="唤醒时间" type="datetime-local" id="due"><select id="repeat" aria-label="重复间隔"><option value="0">仅一次</option><option value="3600000">每小时</option><option value="86400000">每 24 小时</option><option value="604800000">每 7 天</option></select></div>
    <div class="row"><select aria-label="派发目标" id="target"></select><button id="clock">定时</button><button class="primary" id="send">发送 ↑</button></div>
    </div></footer></div>`
  const $=id=>root.getElementById(id)
  const feed=$('feed'),body=$('body')
  let tab='chat',cursor=0,page,admin,dead=false,busy=false,offline=false,locked=false,limit=100,flushing=false,timer,expiryTimer
  const jobs=new Map(),messages=[],pending=new Map()
  const url=(phone?location.origin:bridge.apiBase).replace(/\/$/,'')+apiPrefix+(phone?'/web':'')
  function node(parent,tag,text,cls) {
    const el=document.createElement(tag)
    if(cls)el.className=cls
    if(text!=null)el.textContent=text
    parent.append(el)
    return el
  }
  const row=parent=>node(parent,'div',null,'row')
  const hint=(parent,text)=>node(parent,'p',text,'hint')
  function notice(text=''){$('notice').hidden=!text;$('notice').textContent=text}
  function button(parent,label,fn,cls) {
    const el=node(parent,'button',label,cls)
    el.onclick=async()=>{
      el.disabled=true
      try{await fn()}catch(e){notice(e.message)}finally{el.disabled=false}
    }
    return el
  }
  function card(parent,title,center=false) {
    const div=node(parent,'section',null,'card'+(center?' center':''))
    node(div,'h2',title)
    return div
  }
  function check(parent,text,value) {
    const label=node(parent,'label'),el=node(label,'input')
    el.type='checkbox';el.checked=value;label.append(text)
    return el
  }
  function option(parent,title,value) {
    const el=node(parent,'option',title)
    el.value=value
    return el
  }
  async function api(path,data) {
    const r=await fetch(url+path,{method:data?'POST':'GET',headers:data?{'content-type':'application/json'}:{},
      body:data?JSON.stringify(data):undefined,cache:'no-store',signal:AbortSignal.timeout(12000)})
    const value=await r.json().catch(()=>({error:'未得到有效响应'}))
    if(!r.ok)throw Object.assign(Error(value.error||'服务暂不可用'),{status:r.status})
    return value
  }
  const local=b=>api('/local',b)
  const key=()=>page?'hm.mate.outbox.'+page.agentId+'.'+page.client+'.':''
  function forget(id) {
    pending.delete(id)
    try{localStorage.removeItem(key()+id)}catch{}
  }
  function lock() {
    locked=true
    $('text').value='';$('search').value='';$('target').replaceChildren();$('run').replaceChildren()
    for(const id of pending.keys())forget(id)
    jobs.clear();messages.length=0
    $('control').replaceChildren();$('box').hidden=true;root.querySelector('nav').hidden=true
    feed.replaceChildren();$('status').textContent='已断开'
    hint(card(feed,'连接到你的电脑',true),'请在电脑的「个人 Agent → 管理 → 手机同步」生成新的二维码，用手机浏览器扫码。')
  }
  async function flush() {
    if(flushing||dead||locked||!page)return
    flushing=true
    try {
      for(const [id,cmd] of pending) {
        try{await api('/commands',cmd);forget(id)}
        catch(e){
          if(e.status===401){lock();return}
          if(e.status>=400&&e.status<500){
            forget(id)
            if(cmd.text&&!$('text').value)$('text').value=cmd.text
            notice(e.message)
          } else {offline=true;break}
        }
      }
    } finally{flushing=false}
  }
  async function enqueue(data) {
    if(locked||!page?.home)return
    const cmd={id:crypto.randomUUID(),agentId:page.agentId,...data}
    pending.set(cmd.id,cmd)
    try{localStorage.setItem(key()+cmd.id,JSON.stringify(cmd))}catch{notice('浏览器不允许本地存储，请在同步完成前保留此页。')}
    await flush()
    await sync()
  }
  const cancel=j=>enqueue({op:'cancel',taskId:j.id})
  async function sync() {
    if(busy||locked||dead)return
    busy=true
    try {
      let changed=false
      do {
        const res=await api('/sync?after='+cursor)
        if(dead)return
        if(page&&(page.agentId!==res.agentId||page.client!==res.client)){location.reload();return}
        const start=!page
        const settings=start||page.version!==res.version||(!phone&&!admin)
        page=res
        if(start) {
          try{for(const k of Object.keys(localStorage))if(k.startsWith(key())){
            const c=JSON.parse(localStorage.getItem(k))
            if(c.agentId===page.agentId)pending.set(c.id,c)
          }}catch{}
        }
        if(settings) {
          const target=$('target'),id=target.value
          target.replaceChildren()
          if(page.home)option(target,'Mate · 个人会话',page.home.id)
          for(const t of page.targets)option(target,t.title,t.id)
          if([...target.options].some(o=>o.value===id))target.value=id
          if(!phone)admin=await local()
          controls()
        }
        for(const e of res.events) {
          if(e.seq<=cursor)continue
          if(e.kind==='task')jobs.set(e.task.id,e.task)
          if(e.kind==='message')messages.push(e)
        }
        changed||=settings||res.events.length>0
        cursor=res.cursor
      }while(page.more&&!dead)
      if(dead)return
      if(offline)notice()
      offline=false
      if(changed && (tab!=='settings'||!page.home))render()
      await flush()
      if(!locked)$('status').textContent=pending.size?'有 '+pending.size+' 条待发送':page.paused?'已暂停新任务':'已同步 · '+(phone?'手机':'桌面')
    }catch(e){
      if(phone&&[401,403].includes(e.status)){lock();return}
      offline=true;$('status').textContent='离线 · 自动重连'
      notice((pending.size?'待发送 '+pending.size+' 条，恢复后重试。':'')+e.message)
    }finally{busy=false}
  }
  function controls() {
    const top=$('control');top.replaceChildren()
    if(!phone&&page.home) {
      button(top,'原会话',()=>openSession(page.home.id))
      button(top,page.paused?'继续执行':'暂停',async()=>{await local({op:'pause',value:!page.paused});await sync()})
    }
    if(phone)button(top,'断开',async()=>{await api('/logout',{});lock()})
  }
  async function openSession(sessionId) {
    const r=await bridge.navigation.navigate({target:{kind:'session'},context:{sessionId},placement:'primary'})
    if(r?.status!=='accepted')notice('请从会话列表打开该会话')
  }
  function render(jump=false) {
    const bottom=body.scrollHeight-body.scrollTop-body.clientHeight<80
    const q=$('search').value.trim().toLowerCase()
    for(const btn of root.querySelectorAll('[data-tab]'))btn.setAttribute('aria-selected',String(btn.dataset.tab===tab))
    $('search').hidden=tab==='settings'
    $('box').hidden=!page?.home||tab!=='chat'
    feed.replaceChildren()
    if(!page)return
    if(!page.home&&!phone)return setup()
    if(tab==='settings')return settings()
    const active=[...jobs.values()].filter(live)
    const run=$('run');run.replaceChildren()
    const first=active.find(j=>j.state!=='scheduled')
    if(first) {
      node(run,'span',(first.approval?'等待审批，请打开原会话':labels[first.state])+' · '+first.text,'muted')
      button(run,'停止',()=>cancel(first),'bad')
    }
    if(tab==='jobs') {
      const list=[...jobs.values()].reverse().filter(j=>j.text.toLowerCase().includes(q)).sort((a,b)=>Number(live(b))-Number(live(a)))
      if(!list.length)hint(card(feed,'暂无匹配任务',true),'在对话下方选择会话或定时发送。')
      for(const j of list.slice(0,limit)) {
        const c=node(feed,'div',null,'card')
        const r=row(c)
        node(r,'span',j.approval?'等待审批':labels[j.state],j.state==='done'?'ok':j.state==='failed'||j.state==='uncertain'?'bad':'tag')
        node(r,'b',j.target.title)
        node(r,'small',date(j.due)+(j.repeat?' · 每 '+j.repeat/60000+' 分钟':'')+(j.parent?' · 委派':''))
        node(c,'p',j.text,'bubble')
        const line=row(c)
        if(live(j))button(line,j.state==='scheduled'?'取消唤醒':'停止任务',()=>cancel(j),'bad')
        if(!phone)button(line,'查看会话',()=>openSession(j.target.id))
        if(!live(j))button(line,'复制到草稿',()=>{$('text').value=j.text;select('chat')})
        const result=messages.findLast(m=>m.taskId===j.id && m.role!=='user')
        if(result&&!live(j)) {
          const d=node(c,'details');node(d,'summary','查看结果');node(d,'p',result.text,'bubble')
        }
      }
      if(list.length>limit)button(feed,'更多任务',()=>{limit+=100;render()})
      return
    }
    const history=messages.filter(m=>m.text.toLowerCase().includes(q))
    if(!history.length)hint(card(feed,q?'没有匹配的记录':'今天想完成什么？',true),q?'换个词再试。':'对话会保留在电脑上。可直接交代任务，或点「定时」安排稍后执行。')
    if(history.length>limit)button(feed,'查看更早的记录',()=>{const old=body.scrollHeight;limit+=100;render();body.scrollTop+=body.scrollHeight-old})
    for(const m of history.slice(-limit)) {
      const a=node(feed,'article',null,m.role)
      const j=jobs.get(m.taskId)
      const label=m.role==='user'?({phone:'我 · 手机',desktop:'我 · 桌面',harness:'我 · 原会话',archive:'我 · 导入记录'}[m.source]||'我'):m.role==='assistant'?(j?.target.id===page.home.id||!j?'Mate':j.target.title):'动态'
      node(a,'span',label+'   '+date(m.at)+(j&&m.role==='user'?'   '+labels[j.state]+(j.state==='scheduled'?' · '+date(j.due):''):''),'label')
      node(a,'div',m.text,'bubble')
    }
    if(jump||bottom)body.scrollTop=body.scrollHeight
  }
  function setup() {
    const c=card(feed,'创建你的长期会话',true)
    hint(c,'选择一个现有会话作为模板。Mate 会沿用它的工作区和模型，新建独立的手动审批会话。模板中的聊天记录不会被复制。')
    if(!admin?.sessions.length) {
      node(c,'p','请先在桌面端用受信任的工作区创建一个手动审批、非 AGY 的普通会话。')
      button(c,'刷新会话',refresh)
      return
    }
    const select=node(c,'select',null,'wide')
    for(const s of admin.sessions)option(select,s.title+' · '+s.harnessId,s.id)
    hint(c,'任务会调用该模型，可能产生费用。电脑运行 HarnessMate 时才能自动唤醒。')
    button(c,'创建个人会话',async()=>{
      await local({op:'create',home:true,template:select.value})
      await sync()
    },'primary')
  }
  async function refresh() {
    if(!phone)admin=await local()
    render()
  }
  function settings() {
    if(phone) {
      const c=card(feed,'已连接桌面 Mate')
      node(c,'p',page.home.title+' · '+page.home.harnessId)
      hint(c,'消息和任务保存在电脑上。网络中断时，未提交的指令留在当前浏览器，重新连接后自动发送。管理授权、批准执行或操作电脑请使用桌面端。')
      return
    }
    const p=admin.profile
    const a=card(feed,'会话与长期记忆')
    if(admin.error)node(a,'p',admin.error,'bad')
    hint(a,'个人会话 · '+p.home.title+' · '+p.home.harnessId)
    const memory=node(a,'textarea',null,'wide')
    memory.rows=3;memory.placeholder='例如：用中文回答。汇报任务时先写结论。';memory.maxLength=4000;memory.value=p.memory
    const auto=check(a,'允许 Mate 主动安排后续检查',p.autoWake)
    hint(a,'每个任务最多一次，连续最多三次，可在任务页取消。定时任务仍由你手动设置。')
    const monitor=card(feed,'已授权会话')
    for(const session of [p.home,...p.targets]) {
      const r=row(monitor)
      node(r,'span',session.title,'spacer')
      button(r,'查看',()=>openSession(session.id))
      button(r,'检查状态',async()=>{
        r.querySelectorAll('.status').forEach(el=>el.remove())
        const t=await local({op:'inspect',sessionId:session.id})
        node(r,'span',t.status+(t.pending?' · 等待审批':''),'status tag')
        if(t.turnId)button(r,'停止当前轮次',async()=>{
          await local({op:'interrupt',sessionId:session.id,turnId:t.turnId})
          notice('已请求停止，请检查原会话')
        },'status bad')
      })
    }
    const sessions=card(feed,'可委派的会话')
    hint(sessions,'勾选后，Mate 和已连接的手机都可在这些会话派发新任务。新任务和结果会出现在共享记录里。')
    const chosen=[]
    for(const t of admin.sessions.filter(s=>s.id!==p.home.id)) {
      chosen.push([t.id,check(sessions,t.title+' · '+t.harnessId+' · '+t.status,p.targets.some(s=>s.id===t.id))])
    }
    const add=row(sessions),title=node(add,'input',null,'spacer');title.placeholder='新工作会话名称'
    button(add,'新建会话',async()=>{
      const result=await local({op:'create',home:false,title:title.value,template:p.home.id})
      const t=result.session
      chosen.push([t.id,check(sessions,t.title+' · '+t.harnessId,true)])
      title.value=''
    })
    const desk=card(feed,'电脑操作')
    hint(desk,!admin.windows?'需要 Windows 桌面端及已启用的电脑操作插件。':'授权仅限自己选择的窗口。使用支持 hm_computer_use 的模型，随时可停止。')
    if(admin.windows) {
      const line=row(desk)
      node(line,'span',admin.windowReady?'已授权':admin.windowConnected?'等待选择窗口':'尚未授权')
      button(line,admin.windowConnected?'停止电脑操作':'选择窗口',async()=>{await local({op:admin.windowConnected?'release':'window'});await refresh()})
      button(line,'刷新状态',refresh)
    }
    const web=card(feed,'专属浏览器')
    hint(web,'每行一个允许的 HTTPS 来源。请先保存设置，再打开站点。仅授权可信站点，浏览器使用独立临时目录，关闭后清除。')
    const origins=node(web,'textarea',null,'wide')
    origins.rows=2;origins.placeholder='https://example.org';origins.value=p.origins.join('\n')
    const line=row(web),link=node(line,'input',null,'spacer')
    link.placeholder='要打开的网址';link.value=p.origins[0]||''
    button(line,'打开网页',async()=>{const r=await local({op:'open',url:link.value});notice('已打开 · '+JSON.parse(r.snapshot).title)})
    button(line,'关闭浏览器',async()=>{await local({op:'close'});notice('已关闭')})
    const mobile=card(feed,'手机同步')
    hint(mobile,'手机浏览器扫码，或将链接粘贴到 Mate 伴侣。可查看完整共享对话、派发和停止任务。邀请两分钟内单次有效，请勿转发。授权有效期 30 天。')
    const devices=admin.devices.map(d=>[d.id,check(mobile,'允许已配对设备使用原生同步接口 · '+d.name,p.devices.includes(d.id))])
    if(devices.length)hint(mobile,'原生接口需要手机 App 支持该协议。当前版本可用下方网页入口。')
    if(admin.remoteUrl) {
      const box=node(mobile,'div')
      button(box,'生成手机二维码',async()=>{
        const {url,cells,expiry,fingerprint}=await local({op:'invite'})
        qr.replaceChildren()
        const canvas=node(qr,'canvas'),n=cells.length
        canvas.width=canvas.height=(n+8)*5
        const g=canvas.getContext('2d')
        g.fillStyle='white';g.fillRect(0,0,canvas.width,canvas.height);g.fillStyle='black'
        cells.forEach((r,i)=>r.forEach((v,j)=>{if(v)g.fillRect((j+4)*5,(i+4)*5,5,5)}))
        hint(qr,'核对桌面证书 SHA-256 · '+fingerprint)
        const copy=node(qr,'input',null,'wide')
        copy.readOnly=true;copy.value=url;copy.setAttribute('aria-label','一次性配对链接')
        copy.onclick=()=>copy.select()
        clearTimeout(expiryTimer);expiryTimer=setTimeout(()=>qr.replaceChildren(),Math.max(0,expiry-Date.now()))
      })
      const qr=node(box,'div')
    }else hint(mobile,'需要在「移动配对」启用 HTTPS 地址，启用后刷新。')
    for(const device of admin.links) {
      const r=row(mobile)
      node(r,'span',device.label+' · '+date(device.expiry)+' 到期')
      button(r,'撤销',async()=>{await local({op:'revoke',link:device.id});r.remove()},'bad')
    }
    const archive=card(feed,'接入旧记录')
    hint(archive,'可导入约定格式的 JSON 记录。导入内容会同步至所有已连接设备，并用于上下文。历史任务不会重跑。')
    const history=check(archive,'允许已勾选的原生设备写入历史记录',p.allowHistory)
    const upload=node(archive,'input')
    upload.type='file';upload.accept='.json'
    button(archive,'导入历史',async()=>{
      const file=upload.files[0]
      if(!file||file.size>5000000)throw Error('请选择不超过 5 MB 的 JSON 文件')
      const data=JSON.parse(await file.text())
      if(!Array.isArray(data.records)||!data.source)throw Error('需要 source 和 records')
      let total=0
      for(const record of data.records) {
        const r=await api('/history',{agentId:page.agentId,source:data.source,records:[record]})
        total+=r.added
      }
      notice('新增 '+total+' 条记录，重复内容已跳过')
      await sync()
    })
    const selected=items=>items.filter(([,el])=>el.checked).map(([id])=>id)
    const bar=row(feed)
    button(bar,'保存设置',async()=>{
      await local({op:'configure',memory:memory.value.trim(),autoWake:auto.checked,targets:selected(chosen),devices:selected(devices),
        allowHistory:history.checked,origins:origins.value.split(/\s+/).filter(Boolean),version:p.version})
      await refresh()
      await sync()
      notice('设置已保存')
    },'primary')
    button(bar,'重新加载',refresh)
  }
  async function select(name) {
    if(locked)return
    tab=name;limit=100;notice();$('search').value=''
    if(name==='settings'&&!phone) {
      try{admin=await local()}catch(e){notice(e.message);return}
    }
    render(true)
    if(tab!=='chat')body.scrollTop=0
  }
  for(const btn of root.querySelectorAll('[data-tab]'))btn.onclick=()=>select(btn.dataset.tab)
  $('search').oninput=()=>render(true)
  $('clock').onclick=()=>{
    const input=$('due')
    $('schedule').hidden=!$('schedule').hidden
    $('clock').textContent=$('schedule').hidden?'定时':'取消定时'
    $('send').textContent=$('schedule').hidden?'发送 ↑':'安排'
    if(!$('schedule').hidden&&!input.value)input.value=new Date(Date.now()+(10-new Date().getTimezoneOffset())*60000).toISOString().slice(0,16)
  }
  $('send').onclick=async()=>{
    const text=$('text').value.trim(),scheduled=!$('schedule').hidden
    if(!text)return
    const due=scheduled?new Date($('due').value).getTime():undefined
    if(scheduled&&(!due||due<=Date.now()))return notice('请选择未来的时间')
    notice()
    $('text').value=''
    const cmd={op:'send',text,sessionId:$('target').value,due,repeat:scheduled?Number($('repeat').value):0}
    if(scheduled)$('clock').click()
    try{await enqueue(cmd)}catch(e){notice(e.message);if(!$('text').value)$('text').value=text}
    body.scrollTop=body.scrollHeight
  }
  $('text').onkeydown=e=>{
    if(!phone && e.key==='Enter' && !e.isComposing && !e.shiftKey && e.keyCode!==229){e.preventDefault();$('send').click()}
  }
  async function init() {
    if(phone&&location.hash) {
      const code=location.hash.slice(1).split('.')[0]
      history.replaceState(null,'',location.pathname)
      try{await api('/link',{code})}catch(e){notice(e.message);lock();return}
    }
    await sync()
    if(dead)return
    timer=setInterval(sync,1800)
    window.addEventListener('online',sync)
  }
  init().catch(e=>notice(e.message))
  return ()=>{dead=true;clearInterval(timer);clearTimeout(expiryTimer);window.removeEventListener('online',sync);host.remove()}
}
