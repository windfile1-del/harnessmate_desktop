import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {rm} from 'node:fs/promises';
import {setTimeout as wait} from 'node:timers/promises';
import path from 'node:path';

const argument=process.argv[2];
if (process.platform!=='win32'||!(web?/^\d{1,5}$/:/^[a-zA-Z0-9._:-]{1,128}$/).test(argument)) {
  throw Error('需要 Windows 和有效会话');
}
const base='D:\\Windfile-Temp';
mkdirSync(base,{recursive:true});
const profile=web?mkdtempSync(path.join(base,'hm-web-')):null;
const binary=fileURLToPath(new URL(web?'./BrowserAgent.exe':'./WindowAgent.exe',import.meta.url));
const child=spawn(binary,web?[argument,profile]:[argument],{
  windowsHide:web,cwd:path.dirname(binary),stdio:['pipe','pipe','pipe'],
});
process.stdin.pipe(child.stdin);
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
child.stdin.on('error',()=>child.kill());
process.stdout.on('error',()=>child.kill());
process.stdin.on('end',()=>setTimeout(()=>child.kill(),500).unref());
child.on('error',e=>console.error(e.message));
child.on('close',async code=>{
  if(profile && path.dirname(profile)===base && path.basename(profile).startsWith('hm-web-')){
    // Give the WebView2 browser process time to release cache files on Windows.
    for(let attempt=0;attempt<10;attempt++){
      await wait(380);
      try {await rm(profile,{recursive:true,force:true});break} catch {}
    }
  }
  process.exit(code??1);
});
