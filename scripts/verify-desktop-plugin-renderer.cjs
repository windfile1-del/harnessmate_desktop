// Run with Electron against the resources directory from win-unpacked.
// All fixtures, including Chromium's profile, live in a private scratch directory.
const {app, BrowserWindow, dialog, shell} = require('electron');
const {fork} = require('node:child_process');
const {once} = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const delay = ms => new Promise(r=>setTimeout(r,ms));
const resources=path.resolve(process.argv[2]);
const root=fs.mkdtempSync(path.join(process.env.TEMP,'hm-render-check-'));
const id='hm.plugin.v10-html-native';
const projects=path.join(root,'projects');
const bundled=path.join(root,'bundled-plugins');
for (const key of ['userData','sessionData','logs','crashDumps']) {
  const dir=path.join(root,key);
  fs.mkdirSync(dir);
  app.setPath(key,dir);
}
app.disableHardwareAcceleration();
fs.mkdirSync(projects);
fs.cpSync(path.join(resources,'bundled-plugins',id),path.join(bundled,id),{recursive:true});
fs.writeFileSync(path.join(root,'harnessmate-core.json'),JSON.stringify({bindings:{'application.view.v1':id}}));
let child,win;
async function run() {
  await app.whenReady();
  const env={...process.env, ELECTRON_RUN_AS_NODE:'1', TEMP:root,TMP:root,TMPDIR:root,
    HARNESSMATE_PORT:'0',HARNESSMATE_DATA_DIR:path.join(root,'data'),HARNESSMATE_BUNDLED_PLUGINS_DIR:bundled,
    HARNESSMATE_WEB_DIST:path.join(resources,'web-dist'),HARNESSMATE_BUNDLES_DIR:root,
    HARNESSMATE_LAN_ENABLED:'0',HM_AGY_SIGNATURE_PREWARM:'0',HARNESSMATE_SOURCE_RUN:'0',HARNESSMATE_PLUGIN_DEV_DIR:''};
  child=fork(path.join(resources,'daemon/daemon.cjs'),[],{cwd:root,env,execArgv:['--no-warnings'],windowsHide:true});
  const [ready]=await Promise.race([once(child,'message'),once(child,'exit')]);
  assert.equal(ready.type,'harnessmate:daemon-ready');
  const {port}=ready;
  const url='http://127.0.0.1:'+port+'/';
  const main=path.join(resources,'app.asar','dist');
  win=new BrowserWindow({show:false,width:1440,height:900,webPreferences:{
    contextIsolation:true, nodeIntegration:false,preload:path.join(main,'preload.js'),
    additionalArguments:['--harnessmate-daemon-port='+port],backgroundThrottling:false}});
  // Replace only native dialogs, accepting the new fixture copy in a private directory.
  dialog.showOpenDialog=async()=>({canceled:false,filePaths:[projects]});
  dialog.showMessageBox=async()=>({response:1});
  shell.showItemInFolder=()=>{};
  require(path.join(main,'plugin-customization.js')).registerPluginCustomization(
    e=>e.sender===win.webContents&&e.senderFrame===win.webContents.mainFrame&&e.senderFrame.url.startsWith(url),
    ()=>({child,win}));
  win.webContents.on('console-message',event=>{if(event.level==='error') console.log(event.message.slice(0,200))});
  const js=source=>win.webContents.executeJavaScript(source);
  const until=async source=>{
    for(let n=0;n<120;n++){if(await js(source))return;await delay(150);}
    throw Error('Timeout '+source+' '+await js('document.body.innerText.slice(0,200)'));
  };
  await win.loadURL(url);
  const host='document.querySelector("[data-harnessmate-renderer]")';
  await until(host+'?.shadowRoot?.querySelector("link[href*=custom]")?.sheet != null');
  const edit=op=>js('window.harnessMateBridge.customizePlugin('+JSON.stringify(op)+','+JSON.stringify(id)+')');
  const result=await edit('edit');
  assert.ok(result.watching && result.directory.startsWith(projects+path.sep));
  for(const mark of ['one','two']){
    fs.writeFileSync(path.join(result.directory,'custom.mjs'),
      'export function mount({shadow,signal}){shadow.host.dataset.verified="'+mark+'";signal.addEventListener("abort",()=>{window.cleaned="'+mark+'"})}');
    fs.writeFileSync(path.join(result.directory,'custom.css'),':host {--test-marker:'+mark+';}');
    await until(host+'?.dataset.verified==="'+mark+'" && getComputedStyle('+host+').getPropertyValue("--test-marker").trim()==="'+mark+'"');
    console.log('PASS live DOM and CSS',mark);
  }
  assert.equal(await js('window.cleaned'),'one');
  const page=await edit('create');
  assert.ok(page.directory.startsWith(projects+path.sep));
  const shortcut=host+'?.shadowRoot?.querySelector(\'[data-placement="sidebar"] button[aria-label="我的工具"]\')';
  await until(shortcut+' != null');
  await js(shortcut+'.click()');
  await until('Array.from(document.querySelectorAll("iframe")).some(f=>f.srcdoc.includes("字数统计"))');
  const html=path.join(page.directory,'ui','index.html');
  fs.writeFileSync(html,fs.readFileSync(html,'utf8').replace('字数统计','保存后已更新'));
  await until('Array.from(document.querySelectorAll("iframe")).some(f=>f.srcdoc.includes("保存后已更新"))');
  console.log('PASS open sidebar shortcut and live page update');
  await edit('reset');
  await until(host+'?.shadowRoot && !'+host+'.dataset.verified && window.cleaned==="two"');
  console.log('PASS cleanup, sidebar page and restore');
  const external=path.join(projects,'user.peer-demo');
  fs.mkdirSync(external);
  const marker=path.join(root,'peer-called');
  fs.writeFileSync(path.join(external,'harnessmate-plugin.json'),JSON.stringify({id:'user.peer-demo',
    name:'Peer example',description:'Desktop fixture',apiVersion:4,engines:{pluginApi:'^4.0'},
    version:'1.0.0',main:'index.mjs',executionMode:'in-process',contributes:{}}));
  const code=value=>"import fs from 'node:fs';export function apply(){fs.writeFileSync("+JSON.stringify(marker)+","+JSON.stringify(value)+")}";
  fs.writeFileSync(path.join(external,'index.mjs'),code('first'));
  dialog.showOpenDialog=async()=>({canceled:false,filePaths:[external]});
  dialog.showMessageBox=async(_win,options)=>{
    assert.match(options.detail,/user\.peer-demo/);
    assert.equal(options.defaultId,0);
    return {response:2};
  };
  const linked=await js('window.harnessMateBridge.customizePlugin("watch-local")');
  assert.equal(linked.active,true);
  assert.equal(fs.readFileSync(marker,'utf8'),'first');
  fs.writeFileSync(path.join(external,'index.mjs'),code('second'));
  for(let n=0;n<100&&fs.readFileSync(marker,'utf8')!=='second';n++)await delay(100);
  assert.equal(fs.readFileSync(marker,'utf8'),'second');
  console.log('PASS approved external backend and native live reload');
}
const deadline=setTimeout(()=>{console.error('Renderer test timed out');child?.kill();app.exit(1)},85000);
run().then(()=>finish(0),err=>{console.error(err);return finish(1)});
async function finish(code){
  if(child?.connected){const exit=once(child,'exit');child.send({type:'harnessmate:daemon-stop'});await exit;}
  clearTimeout(deadline);app.exit(code);
}
