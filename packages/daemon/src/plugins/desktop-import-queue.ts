import {randomUUID} from 'node:crypto';

export type DesktopImportReview = {
  id:string; directory:string; digest:string; expected:string|null; builtin:boolean;
};
export type DesktopImportJobState =
  'awaiting_confirmation'|'waiting_for_idle'|'applying'|'applied'|'cancelled'|'failed';
export interface DesktopImportJobSnapshot {
  key:string;
  id:string;
  digest:string;
  state:DesktopImportJobState;
  error?:string;
  updatedAt:number;
}
type Job = {
  key:string;
  requestId:string; review:DesktopImportReview; watch:boolean; sessionId:string; expires:number;
  state:DesktopImportJobState;
  error?:string; updatedAt:number; timer?:NodeJS.Timeout;
  onStateChange?:(job:DesktopImportJobSnapshot)=>void;
  onApplied?:()=>void;
};

/** A model tool must return without waiting for its own turn to finish.
 * Only Electron can approve the pending version. Never persist a pending request. */
export class DesktopImportQueue {
  private jobs=new Map<string,Job>();
  constructor(private busy:()=>boolean,
    private apply:(review:DesktopImportReview, watch:boolean, peer:boolean)=>Promise<unknown>) {}

  private snapshot(job:Job):DesktopImportJobSnapshot {
    return {key:job.key,id:job.review.id,digest:job.review.digest,state:job.state,error:job.error,updatedAt:job.updatedAt};
  }

  private setState(job:Job, state:DesktopImportJobState, error?:string) {
    job.state=state;
    job.error=error;
    job.updatedAt=Date.now();
    job.onStateChange?.(this.snapshot(job));
  }

  status(directory:string,sessionId:string) {
    const job=this.jobs.get(directory);
    if(job?.sessionId!==sessionId||!job)return;
    return {state:job.state,id:job.review.id,digest:job.review.digest,error:job.error};
  }

  listJobs():DesktopImportJobSnapshot[] {
    return [...this.jobs.values()].map(job=>this.snapshot(job));
  }

  cancel(key:string):boolean {
    const job=this.jobs.get(key);
    if(!job||['applied','failed','cancelled','applying'].includes(job.state))return false;
    clearTimeout(job.timer);
    this.setState(job,'cancelled');
    return true;
  }

  requestConfirmation(requestId:string,review:DesktopImportReview,watch:boolean,sessionId:string) {
    if (!process.send || !process.connected) throw Error('请在桌面版中确认插件接入');
    process.send({type:'harnessmate:plugin-confirm',requestId,review,watch,sessionId},err=>{
      if(err)this.decide(requestId,'cancel');
    });
  }

  private pruneExpired() {
    for (const [dir,job] of this.jobs) {
      if (job.expires<Date.now() && job.state!=='applying') this.jobs.delete(dir);
    }
  }

  private startIdleApply(job:Job, peer:boolean) {
    job.expires=Date.now()+30*60_000;
    this.setState(job,'waiting_for_idle');
    const attempt=()=>{
      if (this.jobs.get(job.key)!==job) return;
      if (Date.now()>job.expires) { this.setState(job,'failed','等待空闲超时，请重新确认'); return; }
      if (this.busy() && peer) {
        job.timer=setTimeout(attempt,750);job.timer.unref();return;
      }
      this.setState(job,'applying');
      void this.apply(job.review,job.watch,peer).then(()=>{
        try { job.onApplied?.(); } catch { /* Best-effort post-apply hook (e.g. inbox archive). */ }
        this.setState(job,'applied');
      },e=>{
        this.setState(job,'failed',e instanceof Error?e.message:String(e));
      });
    };
    attempt();
  }

  /** Queue an update that the user already approved in a native Electron dialog. */
  enqueueApproved(
    key:string,
    review:DesktopImportReview,
    watch:boolean,
    peer:boolean,
    hooks?:{ onStateChange?:(job:DesktopImportJobSnapshot)=>void; onApplied?:()=>void },
  ):DesktopImportJobSnapshot {
    this.pruneExpired();
    const previous=this.jobs.get(key);
    if (previous && !['applied','failed','cancelled'].includes(previous.state)) {
      if(previous.review.digest!==review.digest||previous.watch!==watch) {
        throw Error('此更新包正在等待或应用中，请先取消或等待完成');
      }
      return this.snapshot(previous);
    }
    if (this.jobs.size>=64) throw Error('待处理版本过多，请稍后重试');
    const job:Job={
      key,requestId:randomUUID(),review,watch,sessionId:'@inbox',
      state:'waiting_for_idle',expires:Date.now()+30*60_000,updatedAt:Date.now(),
      onStateChange:hooks?.onStateChange,onApplied:hooks?.onApplied,
    };
    this.jobs.set(key,job);
    this.startIdleApply(job,peer);
    return this.snapshot(job);
  }

  submit(review:DesktopImportReview,watch:boolean,sessionId:string) {
    const previous=this.jobs.get(review.directory);
    if (previous && !['applied','failed','cancelled'].includes(previous.state)) {
      if(previous.review.digest!==review.digest||previous.watch!==watch||previous.sessionId!==sessionId)
        throw Error('此目录有待处理的更新，请先完成或取消');
      return this.status(review.directory,sessionId);
    }
    this.pruneExpired();
    if (this.jobs.size>=64) throw Error('待处理版本过多，请稍后重试');
    const job:Job={key:review.directory,requestId:randomUUID(),review,watch,sessionId,
      state:'awaiting_confirmation',expires:Date.now()+120000,updatedAt:Date.now()};
    this.jobs.set(review.directory,job);
    job.timer=setTimeout(()=>this.decide(job.requestId,'cancel'),120000);
    job.timer.unref();
    try { this.requestConfirmation(job.requestId,review,watch,sessionId); }
    catch(error) { this.decide(job.requestId,'cancel'); throw error; }
    return this.status(review.directory,sessionId);
  }

  decide(requestId:string, decision:unknown) {
    const job=[...this.jobs.values()].find(j=>j.requestId===requestId);
    if(!job||job.state!=='awaiting_confirmation')return;
    clearTimeout(job.timer);
    if ((decision!=='peer' && (decision!=='ordinary'||job.review.builtin)) || Date.now()>job.expires) {
      this.setState(job,'cancelled');return;
    }
    this.startIdleApply(job,decision==='peer');
  }

  close() {
    for(const job of this.jobs.values())clearTimeout(job.timer);
    this.jobs.clear();
  }
}
