import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

export function logPaths(command: string) {
  const paths = [];
  const pattern = /(?:^|\s)(?:-LogPath(?:\s+|:)|(?:[12*])?>>?\s*|Tee-Object\s+(?:(?:-FilePath|-LiteralPath)\s+)?)(?:"([^"]+)"|'([^']+)'|([^\s;|&]+))/gi;
  for (const m of command.matchAll(pattern)) {
    const file = m[1] || m[2] || m[3] || '';
    if (/\.(?:log|txt|jsonl|out|err)$/i.test(file) && !/[\x00-\x1f$*?]/.test(file)) paths.push(file);
  }
  return paths;
}

function inside(root: string, file: string) {
  const rel = path.relative(root, file);
  return !!rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

export async function tailLog(root: string, name: string, cursor?: string) {
  const file = path.resolve(root, name);
  if (!inside(root, file) || path.relative(root, file).includes(':')) return;
  const base = await fs.realpath(root);
  const real = await fs.realpath(file);
  if (!inside(base, real) || path.relative(base, real) !== path.relative(root, file)) return;
  const stat = await fs.lstat(real);
  if (!stat.isFile() || stat.nlink !== 1) return;
  const fd = await fs.open(real, 'r');
  try {
    const current = await fd.stat();
    if (current.ino !== stat.ino || current.dev !== stat.dev || current.nlink !== 1 || await fs.realpath(file) !== real) return;
    const head = Buffer.alloc(3);
    await fd.read(head, 0, 3, 0);
    const utf16 = head.readUInt16LE() === 0xfeff || head.readUInt16LE() === 0xfffe;
    const encoding = utf16 ? head[0] === 255 ? 'utf-16le' : 'utf-16be' : 'utf-8';
    const identity = createHash('sha256').update([real,current.dev,current.ino,current.birthtimeMs,encoding].join('|')).digest('hex').slice(0,24);
    const [key, value] = cursor?.split(':') ?? [];
    const offset = Number(value);
    const reset = key !== identity || !Number.isSafeInteger(offset) || offset < 0 || offset > current.size || current.size-offset > 131072;
    let start = reset ? Math.max(0,current.size-65536) : offset;
    if (utf16) start -= start%2;
    const buf = Buffer.alloc(current.size-start);
    const {bytesRead} = await fd.read(buf,0,buf.length,start);
    let end = bytesRead;
    // Defer an incomplete character until the next poll.
    if (utf16) {
      end -= end%2;
      if (end>=2 && ((encoding==='utf-16le'?buf.readUInt16LE(end-2):buf.readUInt16BE(end-2)) & 0xfc00)===0xd800) end-=2;
    } else {
      let last=end-1;
      while(last>=0 && (buf[last]! & 0xc0)===0x80) last--;
      const byte=buf[last] ?? 0;
      if(end-last < (byte>=240?4:byte>=224?3:byte>=192?2:1)) end=last;
    }
    const text = new TextDecoder(encoding).decode(buf.subarray(0,end));
    return { cursor:identity+':'+(start+end), reset, text, modified:current.mtimeMs, name:path.relative(root,file), encoding };
  } finally { await fd.close(); }
}

export async function readTaskLog(opts: {
  cwd:string; command:string; startedAt:number; cursor?:string;
  agy?: {appDataPath:string; nativeSessionId:string}; taskId?:string;
}) {
  for (const file of logPaths(opts.command)) {
    const chunk = await tailLog(opts.cwd,file,opts.cursor).catch(()=>undefined);
    if (chunk) return {...chunk,source:'workspace'};
  }
  const agy = opts.agy;
  if (!agy || !/^[\w-]+$/.test(agy.nativeSessionId)) return;
  const dir = path.join('brain',agy.nativeSessionId,'.system_generated','tasks');
  const root = await fs.realpath(agy.appDataPath);
  const tasks = path.join(root,dir);
  if (await fs.realpath(tasks).catch(()=>null)!==tasks) return;
  const names = (await fs.readdir(tasks)).filter(n=>/^task-\d+\.log$/.test(n));
  const id = opts.taskId || /(?:^|\W)task-(\d+)(?:\.log|\b)/i.exec(opts.command)?.[1];
  let chosen = id ? names.find(n=>n==='task-'+id+'.log') : undefined;
  if (!id) {
    // Only associate a single freshly created task. Never guess the latest of several logs.
    const candidates = [];
    for (const name of names.sort((a,b)=>b.localeCompare(a,undefined,{numeric:true})).slice(0,32)) {
      const st = await fs.lstat(path.join(tasks,name)).catch(()=>undefined);
      if (st?.isFile() && Math.abs(st.birthtimeMs-opts.startedAt)<5000) candidates.push(name);
    }
    if (candidates.length===1) chosen=candidates[0];
  }
  if (!chosen) return;
  const chunk = await tailLog(root,path.join(dir,chosen),opts.cursor).catch(()=>undefined);
  if (chunk) return {...chunk,name:chosen,source:'agy'};
}
