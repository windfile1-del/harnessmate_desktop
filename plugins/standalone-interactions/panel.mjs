export function mount({container,bridge}){
  const host=container.attachShadow({mode:'open'});
  const style=document.createElement('style');
  style.textContent=css;
  const main=document.createElement('section');
  main.innerHTML=
    '<div class="line head"><strong><i></i>'+(web?'网页操作':'Windows · 单窗口')+'</strong><button id="connect" class="primary">'+(web?'启动浏览器':'选择窗口')+'</button></div>'+
    '<p id="hint"></p>'+
    '<div id="controls" hidden>'+
      '<form id="nav" class="line" '+(web?'':'hidden')+'><button type="button" id="back" title="后退">←</button><button type="button" id="forward" title="前进">→</button><button type="button" id="reload" title="刷新">↻</button><input id="url" aria-label="网址" placeholder="输入网址并回车" autocomplete="off"><button>前往</button></form>'+
      '<div class="line"><button id="arm">开启原生工具</button><button id="refresh">读取画面</button><span id="meta"></span></div>'+
      '<form id="task" class="line"><input aria-label="通用任务" id="goal" placeholder="让当前模型执行任务" maxlength="1400" required><button class="primary" id="run">通用执行</button></form>'+
      '<p id="notice">通用执行会把界面文字和控件发送给当前模型，最多 16 轮。请避开敏感信息。</p>'+
    '</div>'+
    '<output role="status" id="status"></output>'+
    '<div id="view" hidden><img id="frame" draggable="false" alt="当前操作画面" tabindex="0"><div id="pointer"><svg width="21" height="25" viewBox="0 0 21 25"><path d="M2 2L19 14L11 15L7 23Z" stroke="white" stroke-width="1.7" fill="currentColor"/></svg><span></span></div></div>'+
    '<div id="idle"><svg viewBox="0 0 68 58" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="56" height="39" rx="6"/><path d="M3 14H59 M10 9h4m4 0h4 M22 51h18m-9-8v8 M43 27L62 41L53 42L49 52Z" fill="var(--bg)"/></svg><b></b><p></p></div>';
  host.append(style,main);
  const el=id=>host.getElementById(id);
  const sessionId=bridge.session?.id,workspaceId=bridge.session?.workspaceId,engine=bridge.session?.harnessId;
  const base=window.harnessMateBridge?.daemonUrl||bridge.apiBase;
  const port=Number(new URL(base).port);
  const root='/api/v1/sessions/'+encodeURIComponent(sessionId);
  const request=(path,body)=>bridge.call('transport.request',{path,...(body?{method:'POST',body:JSON.stringify(body)}:{})});
  const still = c => !disposed && connection===c && c && bridge.session?.id===sessionId;
  const check = c=>{if(!still(c))throw Error('操作已停止')};
  const say = text=>{el('status').textContent=text};
  const initial=web?'启动浏览器':'选择窗口';
  const readable=s=>s?.id===sessionId && s.workspaceId===workspaceId && s.harnessId===engine && s.permissionMode!=='plan' && s.status!=='archived' && s.importMode!=='mirror';
  let connection=null, disposed=false;
  el('idle').querySelector('b').textContent=web?'在侧栏打开网页':'只操作你选中的窗口';
  el('idle').querySelector('p').textContent=web?'独立浏览环境，可手动操作或交给当前模型。':'选择后可以预览控件，模型输入会移动系统鼠标。按 F8 随时停止。';
  el('hint').textContent=web?'独立配置 · 关闭面板结束浏览':'仅限已选窗口 · F8 停止 · 最长 15 分钟';
  main.dataset.theme=bridge.theme;
  const themeOff=bridge.onTheme(t=>main.dataset.theme=t);
  function render(){
    const c=connection;
    main.dataset.active=String(!!c?.ready);
    el('connect').textContent=c?'停止并断开':initial;
    el('connect').className=c?'danger':'primary';
    el('controls').hidden=!c?.ready;
    el('arm').textContent=c?.mode==='native'?'停止原生工具':'开启原生工具';
    el('arm').disabled=c?.mode==='task';
    el('run').disabled=c?.mode!=='manual';
    el('goal').disabled=el('run').disabled;
    for(const b of el('nav').elements)b.disabled=c?.mode!=='manual';
    el('refresh').disabled=c?.mode!=='manual';
    el('notice').textContent=c?.mode==='native'?'已授权本会话原生工具。请在聊天框中发出操作指令。':
      c?.mode==='task'?'正在通过当前 CLI 逐轮执行。停止并断开可终止后续动作。':
      '通用执行会发送界面文字和控件给当前模型，最多 16 轮。请避开敏感信息。';
  }
  async function rpc(c,op,data={}){
    check(c);
    const result=await bridge.requestPluginRoute({path:'/control',method:'POST',body:{op,sessionId,ticket:c.ticket,...data}});
    check(c);
    if(result?.error)throw Error(result.error);
    return result;
  }
  async function session(c,idle=false){
    const result=await request(root);check(c);
    if(!readable(result.session))throw Error('会话或权限已变更，请重新连接');
    if(idle&&result.session.status!=='idle')throw Error('请等待当前会话空闲后再试');
    return result.session;
  }
  async function permissions(c,task=false,manual=false){
    const path='/api/v1/plugins/'+encodeURIComponent(bridge.pluginId)+'/permissions?workspaceId='+encodeURIComponent(workspaceId);
    const {permissions:rows}=await request(path);check(c);
    const needs=['session:read','process:spawn:node',...(!manual?['tools:model']:[]),...(task?['session:send']:[])];
    const missing=needs.filter(k=>!rows?.some(r=>r.capability===k&&r.granted));
    if(missing.length)throw Error('请在插件中心为当前工作区授权 '+missing.join('、'));
  }
  function stop(text='已断开'){
    const c=connection;
    connection=null;
    if(c){
      clearTimeout(c.timer);clearTimeout(c.events);
      const path='/api/v1/plugin-instances/'+encodeURIComponent(bridge.instanceId)+'/routes/control';
      void fetch(new URL(path,base),{method:'POST',headers:{'Content-Type':'application/json'},keepalive:true,
        redirect:'error',body:JSON.stringify({op:'stop',sessionId,ticket:c.ticket})}).catch(()=>{});
    }
    el('frame').removeAttribute('src');el('view').hidden=true;el('idle').hidden=false;
    el('url').value='';el('meta').textContent='';
    render();say(text);
  }
  const contextOff=bridge.onContext(s=>{if(connection&&!readable(s))stop('已切换会话或模式')});
  function show(c,res){
    if(res.frame){
      const f=c.frame=res.frame;
      if(f.url&&host.activeElement!==el('url'))el('url').value=f.url==='about:blank'?'':f.url;
      el('meta').textContent=f.width+'×'+f.height+' · '+f.controls+' 控件';
      if(f.jpeg){
        el('frame').src='data:image/jpeg;base64,'+f.jpeg;
        el('view').hidden=false;el('idle').hidden=true;
      }else{el('view').hidden=true;say('当前窗口只提供控件信息')}
      c.seq=res.seq;
    }
    if(!c.frame)return;
    const x=Math.min(98,100*res.point.x/c.frame.width),y=Math.min(96,100*res.point.y/c.frame.height);
    const cursor=el('pointer');
    cursor.style.left=x+'%';cursor.style.top=y+'%';
    cursor.className=(x>48?'flip ':'')+(y>63?'above':'');
    cursor.querySelector('span').textContent=res.last||'准备就绪';
  }
  async function heartbeat(c){
    if(!still(c))return;
    try{
      const caption=c.caption;c.caption='';
      const res=await rpc(c,'ping',{seq:c.seq,caption});
      if(res.ready&&!c.ready){
        c.ready=true;render();
        say(web?'输入网址，或直接填写通用任务':'已授权所选窗口');
        if(!web)manual({action:'snapshot'});
      }
      if(!c.ready&&Date.now()-c.created>(web?25000:120000))throw Error('启动超时，请检查运行环境');
      show(c,res);
      if(c.mode==='manual'&&web&&c.frame&&!c.acting&&!res.busy&&Date.now()-c.lastRead>1800)manual({action:'snapshot'},true);
      c.timer=setTimeout(()=>heartbeat(c),c.mode==='manual'?360:220);
    }catch(e){if(still(c))stop(e.message)}
  }
  el('connect').onclick=async()=>{
    if(connection)return stop();
    const c=connection={ticket:crypto.randomUUID(),seq:0,mode:'manual',created:Date.now(),lastRead:0};
    render();say(web?'正在启动独立浏览器…':'请在系统弹窗中选择并授权目标窗口');
    try{
      await permissions(c,false,true);await session(c);
      await rpc(c,'open',{port});
      heartbeat(c);
    }catch(e){if(still(c))stop(e.message)}
  };
  async function manual(input,quiet=false){
    const c=connection;
    if(!still(c)||!c.ready||c.mode!=='manual')return;
    c.chain=(c.chain||Promise.resolve()).then(async()=>{
      if(!still(c)||c.mode!=='manual')return;
      c.acting=true;
      try{
        const {text}=await rpc(c,'act',{input,mode:'manual'});
        const info=JSON.parse(text);
        if(!quiet)say(info.loadError||info.title||'已读取画面');
      }catch(e){if(still(c))say(e.message)}
      finally{c.acting=false;c.lastRead=Date.now()}
    });
    return c.chain;
  }
  el('nav').onsubmit=e=>{
    e.preventDefault();
    const raw=el('url').value.trim();
    if(raw){el('url').blur();manual({action:'navigate',url:/^[\w+.-]+:\/\//.test(raw)?raw:'https://'+raw})}
  };
  for(const action of ['back','forward','reload'])el(action).onclick=()=>manual({action});
  el('refresh').onclick=()=>manual({action:'snapshot'});
  if(web){
    const frame=el('frame');
    const pointer=(e,action)=>{
      const f=connection?.frame,r=frame.getBoundingClientRect();
      if(!f||!r.width)return;
      manual({action,x:Math.floor((e.clientX-r.left)*f.width/r.width),y:Math.floor((e.clientY-r.top)*f.height/r.height),
        ...(action==='wheel'?{deltaY:Math.min(1800,Math.max(-1800,Math.round(e.deltaY)))}:{})});
    };
    frame.onclick=e=>{frame.focus();pointer(e,'click')};
    frame.onwheel=e=>{if(connection?.mode==='manual'){e.preventDefault();pointer(e,'wheel')}};
    frame.onkeydown=e=>{
      if(e.ctrlKey||e.altKey||e.metaKey||e.isComposing)return;
      const key=e.key.replace(/^Arrow/,'');
      if(key.length===1||['Tab','Backspace','Enter','Up','Down','Left','Right','Home','End','Delete','PageDown','PageUp'].includes(key)){
        e.preventDefault();e.stopPropagation();
        manual(key.length===1?{action:'text',text:key}:{action:'key',key});
      }
    };
    frame.onpaste=e=>{const text=e.clipboardData?.getData('text');if(text){e.preventDefault();manual({action:'text',text})}};
  }
  async function mode(c,value){
    await rpc(c,'mode',{mode:value});
    c.mode=value;render();
  }
  const delay=ms=>new Promise(r=>setTimeout(r,ms));
  async function observe(c,turn){
    const {events}=await request(root+'/events?afterSeq='+c.after);
    check(c);
    for(const event of events){
      if(event.sessionId!==sessionId||event.seq<=c.after)continue;
      c.after=event.seq;
      const label=summarizeEvent(event);
      if(label)c.caption=label;
      if(turn){
        const result=consumeTurn(turn,event);
        if(result)return result;
      }
    }
  }
  async function stream(c){
    if(!still(c)||c.mode!=='native')return;
    try{
      await observe(c);
      if(Date.now()-c.checked>3000){await permissions(c);await session(c);c.checked=Date.now()}
      c.events=setTimeout(()=>stream(c),600);
    }catch(e){if(still(c))stop(e.message)}
  }
  el('arm').onclick=async()=>{
    const c=connection;
    if(!c||c.changing)return;
    c.changing=true;
    try{
      if(c.mode==='native'){stop('已撤销原生工具授权');return}
      await permissions(c);
      const s=await session(c,true);
      c.after=s.lastSeq;c.checked=Date.now();
      await mode(c,'native');
      say('已开启原生工具，若引擎不支持请改用通用执行');
      stream(c);
    }catch(e){if(still(c))say(e.message)}
    finally{c.changing=false}
  };
  async function task(c,goal){
    await permissions(c,true);
    await session(c,true);
    await mode(c,'task');
    const act=async input=>(await rpc(c,'act',{input,mode:'task'})).text;
    let data=await act({action:'snapshot'});
    for(let step=1;step<=16;step++){
      await permissions(c,true);
      const s=await session(c,true);
      c.after=s.lastSeq;
      const token=crypto.randomUUID();
      const text=instruction(goal,web,token,data,step);
      say('第 '+step+' / 16 轮 · 等待当前模型');
      const {turnId}=await request(root+'/turns',{text,literalText:true,requestId:crypto.randomUUID(),harnessId:engine});
      check(c);
      if(!turnId)throw Error('没有取得轮次回执，已停止');
      const turn={token,sessionId,turnId};
      let result;
      for(let i=0;i<360&&!result;i++){
        await delay(450);check(c);
        result=await observe(c,turn);
      }
      if(!result)throw Error('等待模型超时，已停止');
      if(result.done)return result.done;
      if(step===16)throw Error('已达到 16 轮上限，未执行最后的请求');
      await permissions(c,true);
      await session(c,true);
      c.caption=result.purpose||'执行操作';
      say(c.caption);
      data=await act(result.input);
    }
  }
  el('task').onsubmit=async e=>{
    e.preventDefault();
    const c=connection,goal=el('goal').value.trim();
    if(!goal||!still(c)||c.changing||c.mode!=='manual')return;
    c.changing=true;
    try{
      const answer=await task(c,goal);
      await mode(c,'manual');c.caption='已结束';say(answer);
    }catch(err){if(still(c)){if(c.mode==='task')stop(err.message);else say(err.message)}}
    finally{c.changing=false}
  };
  render();
  return ()=>{disposed=true;stop();contextOff();themeOff();host.replaceChildren()};
}
