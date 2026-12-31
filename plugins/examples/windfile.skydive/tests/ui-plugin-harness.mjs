// Browser integration fixture: real plugin apply + public slot + broker and
// model-tool registration, with a deterministic image-only fake desktop.
// The fixture is not a desktop driver and never accesses accounts, files or network.
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import { apply } from '../index.mjs';
const sessionId='ui-real-session',workspaceId='fixture-workspace';
const meta={sessionId,workspaceId,slot:'inspector.tabs',slotId:'skydive'};
const target={id:'window:fixture',title:'Skydive fixture · real plugin',bounds:{x:30,y:40,width:1000,height:640}};
let image=null,slot,dispose,sequence=0,guideCount=0,clearCount=0,stopCount=0,executeCount=0;
const tools=new Map();
const ctx={
 api:{has:feature=>feature==='tools.model.content.v1'},
 sessions:{get:async id=>id===sessionId?{id,workspaceId}:null,
   capabilities:async()=>({modelToolsEvidence:{status:'ready',transport:'fixture_mcp',discoveredToolCount:8,modelImageUnderstanding:'unverified'}})},
 tools:{register(def){tools.set(def.name,def);return ()=>tools.delete(def.name);}},
 slots:{register(def){slot=def;return ()=>{};}},
 events:{on(){return ()=>{};}},
 effect(fn){dispose=fn();},
};
const fixtureDriver=()=>{
  let stopped=false,pushContextFrames=false;
  return {
    async listWindows(){return [target];},
    async startStream(target,opts){pushContextFrames=opts.pushContextFrames;return {ok:true,stream:{active:true,targetFps:8,captured:sequence,dropped:0,pushContextFrames}};},
    async capture(target,{knownFrameHash}={}){
      if(stopped)throw Error('fixture stopped');
      const now=Date.now();
      // Mock driver pixel identity for a constant fixture; the real native
      // drivers supply RGB hashes. This fixture never reads native pixels.
      const frameHash=createHash('sha256').update(image).digest('hex');
      const same=knownFrameHash===frameHash;
      return {...(same?{unchanged:true}:{dataUrl:image}),width:1000,height:640,targetId:target.id,bounds:target.bounds,foreground:true,capturedAt:now,
        tiles:{algorithm:'sha256-rgb-tiles-v1',tileSize:32,columns:32,rows:20,frameHash},
        stream:{active:true,sequence:++sequence,captured:sequence,dropped:0,captureMs:4,encodeMs:2,capturedAt:now,ageMs:0,targetFps:8,pushContextFrames}};
    },
    async guide(){if(stopped)throw Error('fixture stopped');guideCount++;return {ok:true,visible:true};},
    async clearGuide(){clearCount++;return {ok:true};},
    async execute(){executeCount++;return {ok:false,error:'fixture must not execute desktop input'};},
    async stop(){stopped=true;stopCount++;return {ok:true};},
    async dispose(){},
  };
};
for await(const line of createInterface({input:process.stdin,crlfDelay:Infinity})){
  let value;
  try{
    const req=JSON.parse(line);
    switch(req.kind){
      case 'init':
        if(image)throw Error('already initialized');
        if(typeof req.image!=='string'||!req.image.startsWith('data:image/png;base64,'))throw Error('fixture image invalid');
        image=req.image;apply(ctx,{}, {driverFactory:async()=>fixtureDriver()});
        value={ok:true};break;
      case 'ui':value=await slot.onMessage(req.payload,meta);break;
      case 'tool':{
        const tool=tools.get(req.name);if(!tool)throw Error('unknown fixture tool');
        value=await tool.handler(req.input,meta);break;
      }
      case 'stats':value={ok:true,sequence,guideCount,clearCount,stopCount,executeCount};break;
      case 'dispose':dispose?.();value={ok:true};break;
      default:throw Error('unknown fixture request');
    }
  }catch(e){value={ok:false,error:{message:String(e.message).slice(0,180)}};}
  process.stdout.write(JSON.stringify(value)+'\n');
}
dispose?.();
