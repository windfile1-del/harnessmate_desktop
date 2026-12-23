const {app,BrowserWindow}=require('electron');
const path=require('node:path'),fs=require('node:fs'),http=require('node:http'),assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const dir=path.resolve(process.env.TEMP);
assert(/^D:\\/i.test(dir));
const tmp=fs.mkdtempSync(path.join(dir,'portable-check-'));
const original=path.resolve(process.env.HM_ORIGINAL||path.join(dir,'old-host'));
const log=path.join(dir,'compat.log');
fs.writeFileSync(log,tmp+'\n');
const out=(...args)=>fs.appendFileSync(log,args.map(a=>typeof a==='string'?a:JSON.stringify(a)).join(' ')+'\n');
for(const name of ['userData','sessionData','crashDumps'])app.setPath(name,tmp);
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-background-networking');
const delay=ms=>new Promise(r=>setTimeout(r,ms));
let daemon,win,server,base,session,fixture;
const deadline=setTimeout(()=>{out('TIMEOUT');app.exit(2)},150000);
const api=async(route,body,method=body?'POST':'GET')=>{
  const resp=await fetch(base+'/api/v1/'+route,{method,headers:body?{'Content-Type':'application/json'}:{},body:body?JSON.stringify(body):undefined});
  const raw=await resp.text();
  if(!resp.ok)throw Error(route+' '+resp.status+' '+raw.slice(0,520));
  return JSON.parse(raw);
};
const data=path.join(tmp,'d'),wsdir=path.join(tmp,'workspace');
const plain=process.env.HM_PLAIN==='1';
const viaUi=process.env.HM_CENTER==='1';
const packages=path.resolve(process.env.HM_PACKAGES||'release/standalone-plugins');
app.whenReady().then(async()=>{
  const bundled=path.join(original,'bundled-plugins');
  const keep=['core.harness.codex','core.session-model-tools','core.context-bridge','core.git-inspector','core.task-ledger','core.attachments',
    ...['v10-html-native','session-data-default','session-runtime-default','approval-center','management-default',
      'approval-policy-default','session-explorer','legacy-compat','chat-default'].map(name=>'hm.plugin.'+name)];
  fs.mkdirSync(data);fs.mkdirSync(wsdir);
  const cli=path.join(tmp,'synthetic.cmd');
  fs.writeFileSync(cli,'@echo off\r\nnode "'+path.join(__dirname,'cli.cjs')+'" %*\r\n');
  fs.writeFileSync(path.join(data,'config.json'),JSON.stringify({disabledPlugins:fs.readdirSync(bundled).filter(x=>!keep.includes(x)),binaryOverrides:{codex:cli}}));
  daemon=spawn(process.execPath,[path.join(original,'daemon/daemon.cjs')],{
    env:{...process.env,ELECTRON_RUN_AS_NODE:'1',HARNESSMATE_DATA_DIR:data,HARNESSMATE_PORT:'0',HARNESSMATE_LAN_ENABLED:'0',
      HARNESSMATE_BUNDLED_PLUGINS_DIR:bundled,HARNESSMATE_WEB_DIST:path.join(original,'web-dist'),CODEX_HOME:tmp,USERPROFILE:tmp,HOME:tmp,APPDATA:tmp,LOCALAPPDATA:tmp},
    stdio:['ignore','pipe','pipe','ipc'],windowsHide:true,
  });
  daemon.stderr.on('data',d=>fs.appendFileSync(path.join(tmp,'daemon.log'),d));
  const {port}=await new Promise((resolve,reject)=>{daemon.on('message',m=>{if(m.type==='harnessmate:daemon-ready')resolve(m)});daemon.on('exit',c=>reject(Error('daemon '+c)))});
  base='http://127.0.0.1:'+port;
  out('daemon ready');
  const {workspace}=await api('workspaces',{rootPath:wsdir,name:'隔离验证'});
  if(plain){
    const dirPath=path.join(tmp,'plain');
    fs.mkdirSync(dirPath);
    fs.writeFileSync(path.join(dirPath,'harnessmate-plugin.json'),JSON.stringify({id:'user.plain-driver',name:'Text only',description:'Synthetic text test',version:'1.0.0',apiVersion:4,engines:{pluginApi:'^4.0'},main:'index.mjs',permissions:['harness:driver:register']}));
    fs.copyFileSync(path.join(__dirname,'plain.mjs'),path.join(dirPath,'index.mjs'));
    const req={mode:'local_dir',dirPath};
    const {digest,installedDigest}=await api('plugins/preview',req);
    await api('plugins/install',{...req,expectedDigest:digest,expectedInstalledDigest:installedDigest,trustCode:true});
    await api('plugins/user.plain-driver/permissions',{workspaceId:'__global__',digest,capability:'harness:driver:register',granted:true},'PUT');
    await api('plugins/reload',{});
  }
  async function install(viaCenter){
  for(const id of ['hm.external.web-use','hm.external.computer-use']){
    const req={mode:'local_dir',dirPath:path.join(packages,id)};
    const preview=await api('plugins/preview',req);
    assert(preview.requiresTrust);
    if(viaCenter)await viaCenter(id,req.dirPath,preview.digest);
    const res=viaCenter?await api('plugins'):await api('plugins/install',{...req,expectedDigest:preview.digest,expectedInstalledDigest:preview.installedDigest,trustCode:true});
    const p=res.plugins.find(plugin=>plugin.id===id);
    out(id,p?.runtimeState,p?.enabled,p?.sourceKind,p?.error);
    assert.equal(p.runtimeState,'ACTIVE');
    for(const capability of preview.manifest.permissions){
      await api('plugins/'+id+'/permissions',{workspaceId:workspace.id,digest:preview.digest,capability,granted:true},'PUT');
    }
  }
  }
  if(!viaUi)await install();
  session=(await api('sessions',{workspaceId:workspace.id,harnessId:plain?'plain-fixture':'codex',title:'独立插件验证',permissionMode:'auto'})).session;
  const checkTools=async()=>{
  const model=(await api('sessions/'+session.id+'/commands')).modelTools;
  out('modelTools',model);
  assert(model.count>=2);if(plain)assert.equal(model.status,'unsupported');
  };
  server=http.createServer((req,res)=>{res.setHeader('Content-Type','text/html;charset=utf-8');res.end('<!DOCTYPE html><title>测试表单</title><body style="padding:30px;background:#f7f9fb"><h2>本地测试页</h2><input aria-label="昵称" placeholder="请输入昵称" style="padding:12px"><button style="padding:12px" onclick="document.querySelector(\'p\').textContent=document.querySelector(\'input\').value+\' 已确认\'">确认</button><p>等待操作</p>')});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const url='http://127.0.0.1:'+server.address().port+'/';
  const preload=path.join(original,'app.asar/dist/preload.js');
  out('preload',fs.existsSync(preload));
  win=new BrowserWindow({width:1500,height:980,show:false,webPreferences:{preload,additionalArguments:['--harnessmate-daemon-port='+port],contextIsolation:true,nodeIntegration:false,sandbox:false,backgroundThrottling:false}});
  const wc=win.webContents;
  wc.on('console-message',(_e,l,msg)=>{if(l>=2)out('console',msg.slice(0,200))});
  await win.loadURL(base+'/');
  const q=expr=>wc.executeJavaScript('(()=>{const all=(s,n=document)=>[...n.querySelectorAll(s),...Array.from(n.querySelectorAll("*")).filter(el=>el.shadowRoot).flatMap(el=>all(s,el.shadowRoot))];const one=s=>all(s)[0];const button=t=>all("button").find(b=>b.textContent.trim()===t);return ('+expr+')})()');
  const pic=async name=>{await wc.capturePage();await delay(300);fs.writeFileSync(path.join(dir,name+'.png'),(await wc.capturePage()).toPNG())};
  const until=async (expr,tag)=>{for(let i=0;i<(tag==='no text completion'?400:130);i++){if(await q(expr))return;await delay(160)}await pic('check-failed');out('page',await q('all("button").map(b=>b.textContent.trim()).join(" ").slice(-600)'),await q('all("[role=alert],output").map(x=>x.innerText).slice(-6)'));throw new Error(tag)};
  await until('!!one("[data-act=session]")','no session');
  if(viaUi){
    await q('button("插件工作页").click()');
    const center='all("button").find(b=>b.textContent.includes("设置与插件中心"))';
    await until('!!'+center,'no plugin center');
    await q(center+'.click()');
    await install(async(id,directory,digest)=>{
      await until('!!button("安装 / 创建插件")','no install tab');
      await q('button("安装 / 创建插件").click()');
      await until('!!one("[aria-label=插件目录]")','no directory input');
      await q('(()=>{const e=one("[aria-label=插件目录]");Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(e,'+JSON.stringify(directory)+');e.dispatchEvent(new Event("input",{bubbles:true}));return true})()');
      await delay(180);
      await q('button("预览安装").click()');
      await until('!!button("确认安装")','no confirmation');
      await pic(id+'-install');
      // In this disposable test renderer, accept only the package snapshot just verified.
      await q('(()=>{window.confirm=message=>message.includes('+JSON.stringify(id)+')&&message.includes('+JSON.stringify(digest)+');button("确认安装").click();return true})()');
      await until('!button("确认安装")','installation failed');
      out('installed via center',id);
    });
    wc.reload();
    await delay(3000);
    await until('!!one("[data-act=session]")','no session after install');
  }
  await checkTools();
  await q('one("[data-act=session]").click()');
  await until('!!button("文件")','no toolbar');
  await q('button("文件").click()');
  await until('!!button("浏览器")','no browser tab');
  if(process.env.HM_ONLY_WINDOW!=='1'){
  await q('button("浏览器").click()');
  await until('!!button("启动浏览器")','no module');
  await q('button("启动浏览器").click()');
  await until('!one("#controls")?.hidden&&!!one("#goal")','no browser worker');
  await q('(one("#url").value='+JSON.stringify(url)+',one("#nav").requestSubmit())');
  await until('one("#frame")?.naturalWidth>0','no browser image');
  await pic('external-browser');
  await q('(one("#goal").value="填写昵称并确认",one("#task").requestSubmit())');
  await until('all("output").some(x=>x.innerText.includes("通用调用成功"))','no text completion');
  await delay(600);await pic('external-task');out('text task passed');
  if(!plain){
  await q('button("开启原生工具").click()');
  await until('!!button("停止原生工具")','no native');
  const {turnId}=await api('sessions/'+session.id+'/turns',{text:'fixture-mcp'});
  for(let i=0;i<90;i++){await delay(210);if((await api('sessions/'+session.id)).session.status==='idle')break}
  const records=(await api('sessions/'+session.id+'/events?afterSeq=0')).events.filter(e=>e.turnId===turnId);
  out('mcp turn',records.map(e=>e.type));
  assert(records.some(e=>e.payload.text==='MCP 调用成功'));
  }
  }
  await q('button("电脑操作").click()');
  await until('!!button("选择窗口")','no Windows module');
  await pic('external-windows');
  if(process.env.HM_TEST_WINDOW==='1'){
    fixture=spawn(path.join(dir,'Fixture.exe'),[data,session.id],{windowsHide:false,stdio:['pipe','pipe','pipe']});
    await new Promise((resolve,reject)=>{fixture.stdout.once('data',resolve);fixture.on('error',reject)});
    fixture.stdout.on('data',d=>out('window',d.toString().trim()));
    await q('button("选择窗口").click()');
    await until('one("#frame")?.naturalWidth>0','no window image');
    if(plain){
    await q('(one("#goal").value="查找测试按钮",one("#task").requestSubmit())');
    await until('all("output").some(x=>x.innerText.includes("窗口读取成功"))','no window result');
    }else{
      await q('button("开启原生工具").click()');
      await until('!!button("停止原生工具")','no native window');
      const {turnId}=await api('sessions/'+session.id+'/turns',{text:'fixture-mcp-windows'});
      for(let i=0;i<90;i++){await delay(210);if((await api('sessions/'+session.id)).session.status==='idle')break}
      const records=(await api('sessions/'+session.id+'/events?afterSeq=0')).events.filter(e=>e.turnId===turnId);
      assert(records.some(e=>e.payload.text==='MCP 调用成功'));
    }
    await pic('external-window-task');out('window passed');
    await q('button("停止并断开").click()');
    fixture.stdin.end();
  }
  await delay(5000);
  out('PASS');
}).then(()=>finish(0),e=>{out(String(e.stack));finish(1)});
async function finish(code){
  clearTimeout(deadline);
  win?.destroy();server?.close();fixture?.stdin.end();
  if(daemon?.connected){daemon.send({type:'harnessmate:daemon-stop'});await Promise.race([new Promise(r=>daemon.once('exit',r)),delay(3500)])}
  if(fs.existsSync(path.join(wsdir,'fixture.log')))out(fs.readFileSync(path.join(wsdir,'fixture.log'),'utf8').slice(-700));
  app.exit(code);
}
