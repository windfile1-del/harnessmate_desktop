import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

const resources=path.resolve(process.argv[2] || 'packages/electron/resources');
const work=path.resolve('.tmp');
fs.mkdirSync(work,{recursive:true});
const root=fs.mkdtempSync(path.join(work,'desktop-plugin-edits-'));
const id='hm.plugin.v10-html-native';
const directory=path.join(root,'projects');
fs.mkdirSync(directory);
const shipped=path.join(resources,'bundled-plugins',id);
const original=fs.readFileSync(path.join(shipped,'custom.css'),'utf8');
assert.match(fs.readFileSync(path.join(shipped,'ui/module.mjs'),'utf8'),/customizePlugin/);
assert.match(fs.readFileSync(path.join(shipped,'ui/module.mjs'),'utf8'),/custom\.mjs/);
assert.match(fs.readFileSync(path.join(shipped,'custom.mjs'),'utf8'),/export function mount/);
assert.ok(fs.statSync(path.join(shipped,'ui/module.mjs')).size<2*1024*1024);
const data=path.join(root,'data');
fs.mkdirSync(data);
fs.writeFileSync(path.join(root,'harnessmate-core.json'),JSON.stringify({bindings:{'application.view.v1':id}}));
let edited, page;
for (const phase of ['save', 'restart', 'safe', 'reset', 'verify']) {
  const bundled=path.join(root,phase,id);
  fs.cpSync(shipped,bundled,{recursive:true});
  const env={...process.env, TEMP:root,TMP:root,TMPDIR:root, HARNESSMATE_PORT:'0',
    HARNESSMATE_DATA_DIR:data,HARNESSMATE_BUNDLED_PLUGINS_DIR:path.dirname(bundled),
    HARNESSMATE_BUNDLES_DIR:root,HARNESSMATE_LAN_ENABLED:'0',HM_AGY_SIGNATURE_PREWARM:'0',
    HARNESSMATE_SOURCE_RUN:'0',HARNESSMATE_PLUGIN_DEV_DIR:''};
  const child=fork(path.join(resources,'daemon/daemon.cjs'),phase==='safe'?['--safe-mode']:[],{
    cwd:root,env,execArgv:['--no-warnings'],windowsHide:true,
  });
  const exited=once(child,'exit');
  const deadline=setTimeout(()=>child.kill(),60000);
  async function receive() {
    const [msg]=await Promise.race([once(child,'message'),exited]);
    if (!msg || typeof msg!=='object') throw Error('daemon exited');
    return msg;
  }
  try {
    const ready=await receive();
    assert.equal(ready.type,'harnessmate:daemon-ready');
    const origin='http://127.0.0.1:'+ready.port+'/api/v1/plugins';
    const request=async(action, options={})=>{
      const requestId=randomUUID();
      const reply=receive();
      child.send({type:'harnessmate:plugin-edit',requestId,request:{action,id,...options}});
      const response=await reply;
      assert.equal(response.requestId,requestId);
      if(response.error) throw Error(response.error);
      return response.result;
    };
    const css=async()=>{
      const response=await fetch(origin+'/'+id+'/ui/custom.css');
      assert.equal(response.status,200);
      return response.text();
    };
    const listing=async()=> (await (await fetch(origin)).json()).plugins;
    const until=async(test)=>{
      for(let n=0;n<100;n++) {if(await test())return;await delay(150);}
      throw Error('Timed out waiting for reload in '+phase);
    };
    if (phase==='save') {
      assert.equal(await css(),original);
      page=await request('create',{directory});
      const snapshot=async()=> (await listing()).find(p=>p.id===page.id);
      const first=await snapshot();
      assert.ok(first.devMode && first.enabled && first.contributes.slots[0].key==='sidebar');
      fs.appendFileSync(path.join(page.directory,'ui/index.html'),'\n<!-- changed -->');
      await until(async()=> (await snapshot()).packageDigest!==first.packageDigest);
      const copy=await request('copy',{directory});
      edited=copy.directory;
      const preview=await request('preview',copy);
      assert.ok((await request('watch',preview)).watching);
      const script='export function mount({shadow}) { shadow.host.dataset.edited = "yes" }';
      fs.writeFileSync(path.join(edited,'custom.mjs'),script);
      await until(async()=> (await (await fetch(origin+'/'+id+'/ui/custom.mjs')).text())===script);
      fs.writeFileSync(path.join(edited,'custom.css'),'/* edit 1 */');
      await until(async()=> (await css())==='/* edit 1 */');
      fs.writeFileSync(path.join(edited,'custom.css'),'/* edit 2 */');
      await until(async()=> (await css())==='/* edit 2 */');
    } else if (phase==='restart') {
      assert.equal(await css(),'/* edit 2 */');
      assert.ok((await request('status')).watching);
      await request('rollback');
      assert.equal(await css(),'/* edit 1 */');
      assert.equal((await request('status')).watching,false);
      await request('install',await request('preview',{directory:edited}));
      fs.writeFileSync(path.join(edited,'custom.css'),'/* unlinked */');
    } else if (phase==='safe') {
      assert.equal(await css(),original);
    } else if (phase==='reset') {
      assert.equal(await css(),'/* edit 2 */');
      await request('reset');
      assert.equal(await css(),original);
    } else {
      assert.equal(await css(),original);
      assert.equal((await request('status')).customized,false);
      assert.ok((await listing()).some(p=>p.id===page.id&&p.devMode));
      assert.equal(fs.readFileSync(path.join(edited,'custom.css'),'utf8'),'/* unlinked */');
    }
    console.log('PASS',phase);
  } finally {
    if (child.connected) child.send({type:'harnessmate:daemon-stop'});
    await exited;
    clearTimeout(deadline);
  }
}
console.log('Isolated plugin test data',root);
