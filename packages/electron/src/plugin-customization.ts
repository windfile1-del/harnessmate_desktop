import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { ChildProcess } from 'node:child_process';
import { dialog, ipcMain, shell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';

interface InboxPluginItem {
  id: string;
  toVersion?: string;
  assetWarning?: string;
  status: string;
}

interface InboxPackage {
  sourcePath: string;
  directory: string;
  name: string;
  kind: 'update_bundle' | 'standalone';
  format: 'dir' | 'zip';
  status: string;
  version: string;
  notes?: string;
  digest: string;
  expected: string | null;
  reviewId: string;
  builtin: boolean;
  executionMode?: string;
  permissions: string[];
  plugins: InboxPluginItem[];
  warnings: string[];
  reason?: string;
}

interface EditResult {
  id?: string;
  builtin?: boolean;
  executionMode?: string;
  directory?: string;
  inboxDir?: string;
  version?: string;
  digest?: string;
  expected?: string | null;
  permissions?: string[];
  plugins?: string[];
  packages?: InboxPackage[];
}

async function confirmLocal(win:BrowserWindow,review:EditResult,watch:boolean,sessionId?:string) {
  const buttons=review.builtin?['取消','信任并更新']:['取消','普通权限','信任并接入'];
  const result=await dialog.showMessageBox(win,{
    type:'warning',title:'HarnessMate · 插件版本确认',
    message:(sessionId?'会话请求':'')+(watch?'关联目录并自动加载后续修改':'安装此插件版本')+'？',
    detail:[review.plugins?'插件更新包 '+review.version+'（'+review.plugins.length+' 项）\n'+review.plugins.join('\n'):
      (review.builtin?'内置插件 ':'外部插件 ')+review.id+' · '+review.version,
      review.directory,sessionId?'会话 '+sessionId:'','声明权限 '+(review.permissions?.join('、')||'无'),
      '内容摘要 '+review.digest,
      '信任后可使用与内置插件相同的本机和跨工作区权限，访问文件和账号。'+
        (review.executionMode==='in-process'?'后端直接在宿主进程运行。':''),
      watch?'此目录下以后的修改也会自动执行，请只关联自己控制的目录。':'',
      sessionId?'本机信任版本将在活动轮次结束后切换。':''].filter(Boolean).join('\n\n'),
    buttons,defaultId:0,cancelId:0,noLink:true,
  });
  return result.response===buttons.length-1?'peer':result.response===1?'ordinary':'cancel';
}

export function listenForPluginConfirmations(child:ChildProcess,owner:()=>BrowserWindow|null) {
  const listener=async (raw:unknown)=>{
    const msg=raw as {type?:string;requestId?:string;review?:EditResult;watch?:boolean;sessionId?:string;readyCount?:number;scannedAt?:number;inboxDir?:string};
    if(msg?.type==='harnessmate:plugin-inbox-changed'){
      const win=owner();
      if(win&&!win.isDestroyed()){
        win.webContents.send('desktop:pluginInboxChanged',{
          readyCount:typeof msg.readyCount==='number'?msg.readyCount:0,
          scannedAt:typeof msg.scannedAt==='number'?msg.scannedAt:Date.now(),
          ...(typeof msg.inboxDir==='string'?{inboxDir:msg.inboxDir}:{}),
        });
      }
      return;
    }
    if(msg?.type!=='harnessmate:plugin-confirm'||!msg.requestId||!msg.review)return;
    const win=owner();
    let decision='cancel';
    if(win&&!win.isDestroyed()){
      try{decision=await confirmLocal(win,msg.review,Boolean(msg.watch),msg.sessionId);}catch{/* closed */}
    }
    if(child.connected)child.send({type:'harnessmate:plugin-decision',requestId:msg.requestId,
      decision:owner()===win?decision:'cancel'},()=>{});
  };
  child.on('message',listener);
  child.once('exit',()=>child.off('message',listener));
}

function requestEdit(child: ChildProcess, request: Record<string, unknown>): Promise<EditResult> {
  const requestId = randomUUID();
  return new Promise((resolve, reject) => {
    const finish = (error?: string, value?: EditResult) => {
      clearTimeout(timer);
      child.off('message', message);
      child.off('exit', exited);
      if (error) reject(new Error(error)); else resolve(value ?? {});
    };
    const exited = () => finish('后台已退出，请重新打开插件详情');
    const message = (raw: unknown) => {
      const data = raw as { type?: string; requestId?: string; error?: string; result?: EditResult };
      if (data?.type === 'harnessmate:plugin-result' && data.requestId === requestId) finish(data.error, data.result);
    };
    const timer = setTimeout(() => finish('操作等待超时，请刷新详情确认当前版本'), 90_000);
    child.on('message', message);
    child.once('exit', exited);
    child.send({ type: 'harnessmate:plugin-edit', requestId, request }, error => { if (error) finish(error.message); });
  });
}

export function registerPluginCustomization(
  trustedOwner: (event: IpcMainInvokeEvent) => boolean,
  current: () => { child?: ChildProcess; win: BrowserWindow | null },
) {
  const labels = new Map([
    ['install-local','安装插件版本'], ['watch-local','关联插件目录'],
    ['install-inbox','安装收件箱更新包'], ['set-inbox-dir','设置插件收件箱目录'],
    ['cancel-inbox','取消排队更新'], ['archive-inbox','归档更新包'],
    ['install', '安装自定义版本'], ['watch', '关联并自动更新'], ['edit', '创建并关联可编辑副本'],
    ['reset', '恢复随包原版'], ['rollback', '切回上一版本'], ['detach', '停止自动更新'],
    ['rollback-all', '回退全部热更新插件'], ['reset-all', '全部恢复随包原版'],
    ['refresh', '重新读取工作目录'], ['copy', '导出插件副本'], ['create', '新建独立页面插件'],
  ]);
  let editing = false;
  ipcMain.handle('desktop:customizePlugin', async (event, action: string, id: string, extra?: Record<string, unknown>) => {
    const { child, win } = current();
    const local = action === 'install-local' || action === 'watch-local';
    const inboxRead = action === 'scan-inbox' || action === 'open-inbox';
    const inboxAction = action === 'install-inbox' || action === 'set-inbox-dir' ||
      action === 'cancel-inbox' || action === 'archive-inbox';
    const globalOp = action === 'list-customized' || action === 'rollback-all' || action === 'reset-all';
    if (!trustedOwner(event) || !win || !child?.connected || typeof id !== 'string' ||
        (!local && !globalOp && !inboxRead && !inboxAction && action !== 'create' && !/^[a-z0-9][a-z0-9._-]{0,95}$/.test(id))) throw new Error('桌面后台不可用');
    const send = (op: string, data: object = {}) => {
      if (!trustedOwner(event) || current().child !== child || !child.connected) throw new Error('桌面实例已变更');
      return requestEdit(child, { id, action: op, ...data });
    };
    if (action === 'status' || action === 'list-customized' || action === 'scan-inbox') return send(action);
    if (action === 'open-inbox') {
      const info = await send('get-inbox-dir');
      if (info.inboxDir) await shell.openPath(info.inboxDir);
      return info;
    }
    const label = labels.get(action);
    if (!label || editing) throw new Error('请先完成当前插件操作');
    editing = true;
    try {
      if (action === 'set-inbox-dir') {
        if (extra?.reset === true) {
          return await send('set-inbox-dir', { directory: null });
        }
        const picker = await dialog.showOpenDialog(win, {
          title: '选择插件更新包收件箱目录',
          properties: ['openDirectory', 'createDirectory'],
        });
        if (picker.canceled || !picker.filePaths[0]) return null;
        return await send('set-inbox-dir', { directory: fs.realpathSync(picker.filePaths[0]) });
      }
      if (action === 'cancel-inbox' || action === 'archive-inbox') {
        const sourcePath = typeof extra?.sourcePath === 'string' ? extra.sourcePath : id;
        if (!sourcePath) throw new Error('缺少更新包路径');
        return await send(action, { sourcePath });
      }
      if (action === 'install-inbox') {
        const sourcePath = typeof extra?.sourcePath === 'string' ? extra.sourcePath : id;
        if (!sourcePath) throw new Error('缺少更新包路径');
        const scanned = await send('scan-inbox');
        const pkg = (scanned.packages ?? []).find((p) => p.sourcePath === sourcePath);
        if (!pkg) throw new Error('收件箱中已找不到该更新包，请刷新检测');
        if (pkg.status !== 'ready') throw new Error(pkg.reason || '该更新包当前不满足基线校验');
        const buttons = pkg.builtin ? ['取消', '信任并更新'] : ['取消', '普通权限', '信任并接入'];
        const confirmation = await dialog.showMessageBox(win, {
          type: 'warning',
          title: 'HarnessMate · 收件箱更新确认',
          message: `安装${pkg.kind === 'update_bundle' ? '更新包' : '插件'} ${pkg.name} (${pkg.version})？`,
          detail: [
            `来源：${pkg.sourcePath}（${pkg.format === 'zip' ? 'ZIP 压缩包' : '目录包'}）`,
            pkg.notes ? `更新说明：${pkg.notes}` : '',
            pkg.plugins.length > 0
              ? `包含插件（${pkg.plugins.length} 项）：\n` + pkg.plugins.map((p) => `${p.id}${p.toVersion ? ` · ${p.toVersion}` : ''} [${p.status}]`).join('\n')
              : '',
            `声明权限：${pkg.permissions.join('、') || '无'}`,
            `内容摘要：${pkg.digest}`,
            pkg.warnings.length > 0 ? `兼容提醒：\n${pkg.warnings.join('\n')}` : '',
            '如当前有活动对话轮次，将自动排队等本轮空闲后切换，完成后自动归档至 .installed/。',
          ].filter(Boolean).join('\n\n'),
          buttons,
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        });
        const decision = confirmation.response === buttons.length - 1 ? 'peer'
          : confirmation.response === 1 ? 'ordinary' : 'cancel';
        if (decision === 'cancel') return null;
        return await send('install-inbox', {
          sourcePath: pkg.sourcePath,
          digest: pkg.digest,
          expected: pkg.expected,
          peer: decision === 'peer',
        });
      }
      if (action === 'rollback-all' || action === 'reset-all') {
        const listed = (await send('list-customized')) as { items?: Array<{ id: string; release?: string }> };
        const items = Array.isArray(listed?.items) ? listed.items : [];
        if (items.length === 0) return { count: 0, ids: [] };
        const summary = items.map((item) => item.release ? `${item.id} (${item.release})` : item.id).join('\n');
        const confirmation = await dialog.showMessageBox(win, {
          type: 'warning',
          title: 'HarnessMate · 插件恢复确认',
          message: `${label}（共 ${items.length} 个）？`,
          detail: [
            summary,
            action === 'rollback-all'
              ? '将把以上内置插件切回上一版本（首次热更新将自动还原为随包原版），并停止目录监听。'
              : '将把以上内置插件全部恢复为随包原版，并停止目录监听。',
            '数据库和会话记录不会受到影响。',
          ].join('\n\n'),
          buttons: ['取消', label],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        });
        if (confirmation.response !== 1) return null;
        return await send(action);
      }
      const writing = ['copy', 'create', 'edit'].includes(action);
      let directory: string | undefined;
      if (writing || local || action === 'watch' || action === 'install') {
        const picker = await dialog.showOpenDialog(win, {
          title: label + (writing ? ' · 选择保存位置，将创建新文件夹' : ' · 选择插件或更新包目录'),
          properties: ['openDirectory', ...(writing ? ['createDirectory' as const] : [])],
        });
        if (picker.canceled || !picker.filePaths[0]) return null;
        directory = fs.realpathSync(picker.filePaths[0]);
        if (writing) {
          const copy = await send(action === 'create' ? 'create' : 'copy', { directory });
          directory = copy.directory!;
          if (action !== 'edit') {
            shell.showItemInFolder(directory);
            return copy;
          }
        }
      }
      const link = action === 'watch' || action === 'edit' || action === 'watch-local';
      const preview = directory ? await send(local?'inspect-local':'preview', { directory }) : await send('status');
      if (local) {
        if (!preview.id || !preview.digest || preview.expected === undefined) throw Error('版本信息不完整，无法确认');
        id = preview.id;
        if(link&&preview.plugins)throw Error('批量更新请使用“从目录安装”');
        const decision=await confirmLocal(win,preview,link);
        if(decision==='cancel')return null;
        return send(action,{directory,digest:preview.digest,expected:preview.expected,peer:decision==='peer'});
      }
      const details = [
        '内置插件 ' + id,
        ...(directory ? ['目录 ' + directory, '版本 ' + preview.version, '声明权限 ' + (preview.permissions?.join('、') || '无'),
          '内容摘要 ' + preview.digest, '自定义代码可能获得宿主进程权限，访问电脑上的文件和账号。仅使用你完全信任的代码。'] : []),
        ...(link ? ['保存后会自动执行此目录的新代码，重新启动后仍然关联。请勿使用他人可写的目录。'] : []),
        ...(action === 'rollback' || action === 'reset' ? ['将停止目录监听，保留工作副本。数据库和外部操作不会回退。'] : []),
      ];
      const confirmation = await dialog.showMessageBox(win, {
        type: 'warning', title: 'HarnessMate · 自定义内置插件', message: label + '？',
        detail: details.join('\n\n'), buttons: ['取消', label], defaultId: 0, cancelId: 0, noLink: true,
      });
      if (action === 'edit' && directory) shell.showItemInFolder(directory);
      if (confirmation.response !== 1) return null;
      return await send(link ? 'watch' : action, {
        directory, digest: preview.digest, expected: directory ? preview.expected : preview.digest,
      });
    } finally { editing = false; }
  });
}
