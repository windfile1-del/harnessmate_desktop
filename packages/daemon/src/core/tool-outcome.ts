import path from 'node:path';
import { CommandEvidenceV1Schema } from '@harnessmate/protocol';

export function workspacePath(raw:string,cwd:string){
  const clean=raw.trim().replace(/^\/(?=[a-z]:[\\/])/i,'');
  const api=/^[a-z]:[\\/]/i.test(cwd)?path.win32:path;
  const rel=cwd&&api.isAbsolute(clean)?api.relative(cwd,clean):clean;
  return (rel==='..'||rel.startsWith('..'+api.sep)||api.isAbsolute(rel)?clean:rel).replace(/\\/g,'/').replace(/^\.\//,'');
}

export function nonzeroExit(raw:unknown, output:string){
  const fields=raw&&typeof raw==='object'?raw as Record<string,unknown>:{};
  if (fields.commandEvidence !== undefined) {
    try {
      const parsed = CommandEvidenceV1Schema.safeParse(fields.commandEvidence);
      if (parsed.success) {
        const ev = parsed.data;
        if (ev.outcome === 'exited') return ev.exitCode !== 0;
        return ev.outcome === 'timeout' || ev.outcome === 'output_limit' || ev.outcome === 'spawn_error';
      }
    } catch {
      // Fall through defensively on malformed/hostile objects.
    }
  }
  const check=(value:unknown)=>
    (typeof value==='string'||typeof value==='number')&&/^-?\d+$/.test(String(value))?Number(value)!==0:undefined;
  const direct=check(fields.exit_code??fields.exitCode??fields.ExitCode);
  if(direct!==undefined)return direct;
  const trimmed=output.trim();
  if(trimmed.startsWith('{')&&trimmed.endsWith('}')){
    try{
      const parsed=JSON.parse(trimmed) as Record<string,unknown>;
      const fromJson=check(parsed?.exit_code??parsed?.exitCode??parsed?.ExitCode);
      if(fromJson!==undefined)return fromJson;
    }catch{/* Fall through to text wrapper matching. */}
  }
  const cmd=output.match(/^\s*Command exited with code\s+(-?\d+)\b/im);
  const kv=output.match(/^\s*(?:\{\s*)?["']?exit_?code["']?\s*[:=]\s*["']?(-?\d+)\b/im);
  return (cmd?Number(cmd[1])!==0:false)||(kv?Number(kv[1])!==0:false);
}
