/** Optional official Gemini Live BidiGenerateContent transport.
 * Actual continuous input: realtimeInput.video messages (up to 1 FPS) can
 * arrive during generation. Ordinary CLI/MCP snapshot mode does not use this.
 * No microphone, no playback, no implicit account credentials or endpoints.
 * https://aistudio.google.com/api-reference/live/bidi-generate-content
 * https://aistudio.google.com/docs/live-api/capabilities#proactive-video
 */
export const GEMINI_LIVE_ENDPOINT='wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
export const GEMINI_LIVE_MODELS=Object.freeze(['gemini-live-1','gemini-4-live']);
const MAX_IMAGE_BYTES=2*1024*1024;
const MAX_FRAME_B64=Math.ceil(MAX_IMAGE_BYTES/3)*4;
const FRAME_INTERVAL_MS=1000;
const ID=/^[a-zA-Z0-9_.:-]{1,180}$/;
const NAME=/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/;
const IMAGE=/^data:(image\/(?:jpeg|png));base64,([a-zA-Z0-9+/]+={0,2})$/;
function object(value){return value!==null&&typeof value==='object'&&!Array.isArray(value);}
function publicError(message){return new Error(message);}
function requireString(value,max){return typeof value==='string'&&value.length>0&&value.length<=max;}
function validateFrame(dataUrl){
 if(typeof dataUrl!=='string'||dataUrl.length>MAX_FRAME_B64+40)throw publicError('Invalid or oversized Live frame.');
 const match=IMAGE.exec(dataUrl);if(!match)throw publicError('Only inline PNG/JPEG Live frames are accepted.');
 const bytes=Buffer.from(match[2],'base64');
 if(!bytes.length||bytes.length>MAX_IMAGE_BYTES||bytes.toString('base64')!==match[2]||
   (match[1]==='image/png'?!bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])):!bytes.subarray(0,3).equals(Buffer.from([255,216,255]))))throw publicError('Invalid Live frame encoding.');
 return{mimeType:match[1],data:match[2]};
}
function normalizeDeclarations(tools){
 if(!Array.isArray(tools)||!tools.length||tools.length>16)throw publicError('Expected a bounded list of Live function declarations.');
 const declarations=tools.flatMap(t=>object(t)&&Array.isArray(t.functionDeclarations)?t.functionDeclarations:[t]);
 if(declarations.length>16)throw publicError('Too many Live tool declarations.');
 const names=new Set();
 return declarations.map(t=>{
  if(!object(t)||typeof t.name!=='string'||!NAME.test(t.name)||names.has(t.name)||!requireString(t.description,1800)||!object(t.parameters??t.inputSchema))throw publicError('Invalid Live function declaration.');
  names.add(t.name);
  const declaration={name:t.name,description:t.description,parameters:t.parameters??t.inputSchema,behavior:'BLOCKING'};
  if(Buffer.byteLength(JSON.stringify(declaration),'utf8')>32*1024)throw publicError('Live function schema too large.');
  return declaration;
 });
}
function usage(value){
 const out={};for(const key of ['promptTokenCount','responseTokenCount','totalTokenCount','cachedContentTokenCount','thoughtsTokenCount','toolUsePromptTokenCount'])
  if(Number.isFinite(value?.[key])&&value[key]>=0)out[key]=value[key];
 return out;
}
function safeResult(value){
 if(!object(value))throw publicError('Live function response must be an object.');
 // Tool results carry structured receipts only. The video data travels on its
 // independent realtime stream; never accidentally duplicate it here.
 const text=JSON.stringify(value,(key,child)=>{
  if(/(?:dataurl|base64|secret|credential|authorization|token|password|apikey)/i.test(key))return undefined;
  if(typeof child==='string'&&/data:image\/[^;,]+;base64,/.test(child))return '[image omitted]';
  return child;
 });
 if(Buffer.byteLength(text,'utf8')>48*1024)throw publicError('Live function response exceeds the metadata limit.');
 return JSON.parse(text);
}

export function createGeminiLiveTransport({ctx,workspaceId,sessionId,apiKey,model='gemini-live-1',transportOverride,now=Date.now,performanceNow=()=>performance.now()}={}){
 if(!ID.test(String(workspaceId??''))||!ID.test(String(sessionId??'')))throw publicError('A concrete authorized workspace and session are required.');
 if(typeof model!=='string'||!GEMINI_LIVE_MODELS.includes(model.replace(/^models\//,'')))throw publicError('Choose a supported Gemini Live model (gemini-live-1 or gemini-4-live).');
 model=model.replace(/^models\//,'');
 let key=typeof apiKey==='string'?apiKey.trim():'';
 if(!/^[A-Za-z0-9._~-]{12,256}$/.test(key))throw publicError('An explicitly provided Gemini API key is required.');
 let socket,phase='new',callback=()=>{},lastVideo=-Infinity,closedOnce=false,pendingWrites=0;
 let chain=Promise.resolve(),readyResolve,readyReject,declaredNames=new Set();
 const seen=new Set(),pendingCalls=new Map(),canceled=new Set();
 const report=(event)=>{
  try { Promise.resolve(callback(event)).catch(()=>{void close();}); }
  catch {void close();}
 };
 function reportClosed(code=1000){if(closedOnce)return;closedOnce=true;report({type:'closed',code});}
 async function close(){
  key='';
  if(phase==='closed'){reportClosed();return;}
  phase='closed';readyReject?.(publicError('Live setup closed.'));
  pendingCalls.clear();canceled.clear();
  const old=socket;socket=undefined;
  if(old)try{await old.close();}catch{/* no reconnect or replay */}
  reportClosed();
 }
 function fail(code,message){
  if(phase==='closed')return;
  report({type:'error',code,message});
  readyReject?.(publicError(message));
  void close();
 }
 async function wire(message,{video=false,allowSetup=false}={}){
  if(!socket||(phase!=='ready'&&!(allowSetup&&phase==='connecting')))throw publicError('Live transport not ready.');
  // A new frame is ephemeral; never queue it behind old frames or tool results.
  if(video&&pendingWrites>0)return false;
  if(pendingWrites>=8){fail('SEND_BACKLOG','Live transport overloaded; connection closed.');throw publicError('Live transport overloaded.');}
  const data=JSON.stringify(message);
  if(Buffer.byteLength(data,'utf8')>3*1024*1024)throw publicError('Live message exceeds transport limit.');
  pendingWrites++;
  const operation=chain.then(async()=>{
   if(!socket||phase==='closed')throw publicError('Live transport closed.');
   await socket.send(data);
  });
  chain=operation.catch(()=>{});
  try{await operation;return true;}
  catch{fail('SEND_UNCONFIRMED','Live transport send outcome is unknown; no automatic retry.');throw publicError('Live transport send outcome is unknown.');}
  finally{pendingWrites--;}
 }
 function parseMessage(raw){
  let value;try{value=JSON.parse(raw);}catch{fail('INVALID_WIRE_MESSAGE','Invalid Live service message.');return;}
  if(!object(value)){fail('INVALID_WIRE_MESSAGE','Invalid Live service message.');return;}
  if(value.setupComplete!==undefined){
   if(phase!=='connecting'||!object(value.setupComplete)){fail('INVALID_SETUP','Invalid Live setup acknowledgement.');return;}
   phase='ready';readyResolve?.();report({type:'ready',model,videoInputFpsLimit:1,proactiveVideo:true});return;
  }
  if(value.error!==undefined){fail('PROVIDER_ERROR','Gemini Live rejected the request or closed the session. Check the configured API entitlement and model.');return;}
  if(value.goAway!==undefined){fail('PROVIDER_GO_AWAY','Gemini Live requested session shutdown; no automatic reconnection.');return;}
  if(phase!=='ready')return;
  if(value.usageMetadata)report({type:'usage',...usage(value.usageMetadata)});
  if(object(value.toolCallCancellation)&&Array.isArray(value.toolCallCancellation.ids)){
   const ids=value.toolCallCancellation.ids.filter(x=>typeof x==='string'&&x.length<=180).slice(0,32);
   for(const id of ids){canceled.add(id);pendingCalls.delete(id);}
   if(ids.length)report({type:'toolCancel',ids});
  }
  if(object(value.toolCall)){
   const calls=value.toolCall.functionCalls;
   if(!Array.isArray(calls)||!calls.length||calls.length>8){fail('INVALID_TOOL_CALL','Invalid Live function calls.');return;}
   for(const call of calls){
    if(!object(call)||typeof call.id!=='string'||!ID.test(call.id)||typeof call.name!=='string'||!declaredNames.has(call.name)||!object(call.args??{})||Buffer.byteLength(JSON.stringify(call.args??{}),'utf8')>32*1024||seen.has(call.id)||seen.size>=256){
     fail('INVALID_TOOL_CALL','Unknown, repeated or malformed Live function call; stopped without replay.');return;
    }
    seen.add(call.id);pendingCalls.set(call.id,call.name);
   }
   for(const call of calls)report({type:'toolCall',id:call.id,name:call.name,args:call.args??{}});
  }
  const server=value.serverContent;
  if(object(server)){
   if(server.interrupted===true){for(const id of pendingCalls.keys())canceled.add(id);pendingCalls.clear();report({type:'interrupted'});}
   const transcript=server.outputTranscription?.text;
   if(typeof transcript==='string'&&transcript)report({type:'text',text:transcript.slice(0,4000)});
   else if(Array.isArray(server.modelTurn?.parts))for(const part of server.modelTurn.parts){
    // Native audio output bytes are deliberately discarded, never played or logged.
    if(typeof part.text==='string'&&part.text&&!part.thought)report({type:'text',text:part.text.slice(0,4000)});
   }
   if(server.turnComplete===true)report({type:'turnComplete',interrupted:server.interrupted===true});
  }
 }
 async function readLoop(){
  try{
   while(socket&&phase!=='closed'){
    const current=socket,event=await current.receive(2000);
    if(socket!==current||phase==='closed')return;
    if(event?.type==='idle')continue;
    if(event?.type==='closed'){fail('TRANSPORT_CLOSED','Gemini Live connection closed; no automatic retry.');return;}
    if(event?.type!=='message'||typeof event.data!=='string'){fail('INVALID_WIRE_MESSAGE','Invalid WebSocket event.');return;}
    parseMessage(event.data);
   }
  }catch{if(phase!=='closed')fail('TRANSPORT_ERROR','Gemini Live connection unavailable or authorization expired.');}
 }
 async function connect({systemInstruction,tools,onEvent}={}){
  if(phase!=='new')throw publicError('Live transport is not reusable.');
  if(!requireString(systemInstruction,12000)||typeof onEvent!=='function')throw publicError('A bounded Live task instruction and event callback are required.');
  const declarations=normalizeDeclarations(tools);declaredNames=new Set(declarations.map(t=>t.name));callback=onEvent;
  if(!transportOverride&&(!ctx?.api?.has?.('net.websocket.v1')||typeof ctx?.net?.openWebSocket!=='function'))throw publicError('This HarnessMate build does not support scoped Live WebSockets.');
  phase='connecting';
  const endpoint=new URL(GEMINI_LIVE_ENDPOINT);endpoint.searchParams.set('key',key);key='';
  try{
   const open=transportOverride??((url,init)=>ctx.net.openWebSocket(url,init));
   const opened=await open(endpoint.href,{workspaceId,sessionId,maxDurationMs:120000});
   // Never keep credentials in a retained URL object.
   endpoint.search='';
   if(phase==='closed'){await opened.close().catch(()=>{});throw publicError('Live connection closed during setup.');}
   socket=opened;
   if(typeof socket?.send!=='function'||typeof socket?.receive!=='function'||typeof socket?.close!=='function')throw publicError('Invalid WebSocket SDK handle.');
   let timer;
   const ready=new Promise((resolve,reject)=>{readyResolve=resolve;readyReject=reject;timer=setTimeout(()=>reject(publicError('Live setup timed out.')),10000);});
   void ready.catch(()=>{}); // a wire failure may reject ready before its await
   void readLoop();
   try{
    await wire({setup:{model:'models/'+model,generationConfig:{responseModalities:['AUDIO'],thinkingConfig:{thinkingLevel:'MINIMAL'}},outputAudioTranscription:{},systemInstruction:{parts:[{text:systemInstruction}]},proactivity:{proactiveAudio:true,proactiveVideo:true},tools:[{functionDeclarations:declarations}]}},{allowSetup:true});
    await ready;
   }finally{clearTimeout(timer);}
  }catch{endpoint.search='';key='';if(phase!=='closed')fail('LIVE_SETUP_REJECTED','Gemini Live setup could not be established. No other endpoint or account was tried.');throw publicError('Gemini Live setup could not be established.');}
 }
 async function sendVideo({dataUrl,frameId}={}){
  if(typeof frameId!=='string'||!ID.test(frameId))throw publicError('Live frame ID required.');
  if(phase!=='ready')throw publicError('Live transport not ready.');
  const tick=performanceNow();if(tick-lastVideo<FRAME_INTERVAL_MS)return{sent:false,frameId,reason:'rate_limited'};
  const video=validateFrame(dataUrl);
  if(pendingWrites>0)return{sent:false,frameId,reason:'backpressure'};
  lastVideo=tick;
  const sent=await wire({realtimeInput:{video}},{video:true});
  return sent?{sent:true,frameId,sentAt:now(),bytes:Buffer.from(video.data,'base64').length}:{sent:false,frameId,reason:'backpressure'};
 }
 async function sendText(text){
  if(!requireString(text,8000))throw publicError('Invalid Live text input.');
  return wire({realtimeInput:{text}});
 }
 async function sendToolResult({id,name,result}={}){
  if(typeof id!=='string'||!pendingCalls.has(id)||pendingCalls.get(id)!==name||canceled.has(id))return false;
  const response=safeResult(result);pendingCalls.delete(id);
  await wire({toolResponse:{functionResponses:[{id,name,response}]}});return true;
 }
 return{connect,sendVideo,sendText,sendToolResult,close};
}
