import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const src = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(src, '../..');
const release = path.join(repo, 'release/standalone-plugins');
const read = name => fs.readFileSync(path.join(src, name), 'utf8');
const framework = path.join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319');
if (!/^D:[\\/]/i.test(process.env.TEMP ?? '')) throw new Error('请先将 TEMP 和 TMP 设在 D 盘');
for (const web of [true, false]) {
  const name = web ? 'web-use' : 'computer-use';
  const id = 'hm.external.' + name;
  const title = web ? '浏览器' : '电脑操作';
  const target = path.join(release, id);
  fs.mkdirSync(path.join(target, 'ui'), {recursive:true});
  const manifest = {
    id, name: web ? 'Web Use · 侧栏浏览器' : 'Computer Use · Windows', version:'1.0.0',
    description: (web ? '用独立浏览器浏览网页、查看元素并执行操作。' : '在 Windows 上选择一个窗口，F8 随时停止。') + '支持原生工具与通用会话任务，需要本机 Node.js 22+。',
    category:'tool', apiVersion:4, engines:{pluginApi:'^4.0.0'}, main:'index.mjs',
    permissions:['session:read','process:spawn:node','tools:model','session:send'],
    contributes:{slots:[{slot:'inspector.tabs', id:name, title, order:web?5:6, ui:'ui/index.html', module:'ui/module.mjs'}]},
  };
  const put = (file, data) => fs.writeFileSync(path.join(target, file), data);
  put('harnessmate-plugin.json', JSON.stringify(manifest,null,2)+'\n');
  const prefix = 'const web = '+web+';\n';
  put('index.mjs',prefix+read('actions.mjs')+'\n'+read('runtime.mjs'));
  put('ui/module.mjs',prefix+'const css = '+JSON.stringify(read('panel.css'))+';\n'+read('protocol.mjs')+'\n'+read('panel.mjs'));
  put('ui/index.html','<!doctype html><meta charset="utf-8"><p>请在桌面端使用默认的模块挂载方式打开此扩展。</p>');
  put('worker.mjs', prefix+read('worker.mjs'));
  if (web) {
    const sdk=process.env.WEBVIEW2_SDK||path.join(process.env.TEMP,'webview2-1.0.2903.40');
    const dlls=['Microsoft.Web.WebView2.Core.dll','Microsoft.Web.WebView2.WinForms.dll'];
    for (const file of [...dlls.map(n=>'lib/net462/'+n),'runtimes/win-x64/native/WebView2Loader.dll','LICENSE.txt','NOTICE.txt']) {
      fs.copyFileSync(path.join(sdk,file),path.join(target,path.basename(file)));
    }
    execFileSync(path.join(framework,'csc.exe'), [
      '/nologo','/target:exe','/platform:x64','/codepage:65001','/optimize+','/out:'+path.join(target,'BrowserAgent.exe'),
      '/r:System.Windows.Forms.dll','/r:System.Drawing.dll','/r:System.Web.Extensions.dll',
      ...dlls.map(n=>'/r:'+path.join(target,n)), path.join(src,'BrowserAgent.cs'),
    ],{stdio:'inherit',windowsHide:true});
  } else {
    execFileSync(path.join(framework,'csc.exe'), [
      '/nologo','/target:winexe','/codepage:65001','/optimize+','/out:'+path.join(target,'WindowAgent.exe'),
      '/r:System.Windows.Forms.dll','/r:System.Drawing.dll','/r:System.Web.Extensions.dll',
      ...['UIAutomationClient','UIAutomationTypes','WindowsBase'].map(n=>'/r:'+path.join(framework,'WPF',n+'.dll')),
      path.join(src,'WindowAgent.cs'),
    ], {stdio:'inherit',windowsHide:true});
  }
  for (const file of ['index.mjs','worker.mjs','ui/module.mjs']) {
    execFileSync(process.execPath,['--check',path.join(target,file)],{stdio:'inherit',windowsHide:true});
  }
  execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',
    "Compress-Archive -LiteralPath $env:HM_PACKAGE_DIR -DestinationPath ($env:HM_PACKAGE_DIR + '.zip') -Force -ErrorAction Stop"],
    {env:{...process.env,HM_PACKAGE_DIR:target},windowsHide:true});
  console.log(target);
}
fs.copyFileSync(path.join(src,'README.md'),path.join(release,'安装与使用.md'));
