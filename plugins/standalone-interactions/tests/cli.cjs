const fs=require('node:fs'),path=require('node:path');
const log=(...args)=>fs.appendFileSync(path.resolve('fixture.log'),args.join(' ')+'\n');
if(process.argv.includes('--version')){console.log('codex-cli 0.150.0');process.exit()}
const line=require('node:readline').createInterface({input:process.stdin});
const send=message=>console.log(JSON.stringify({jsonrpc:'2.0',...message}));
const thread={id:'fixture-001',cwd:process.cwd()};
line.on('line',async raw=>{
  const {method,id,params}=JSON.parse(raw);
  const reply=result=>send({id,result});
  if(id===undefined)return;
  if(method==='thread/start'||method==='thread/resume')return reply({thread,model:'fixture'});
  if(method==='model/list')return reply({data:[],nextCursor:null});
  if(method==='account/read')return reply({account:null,requiresOpenaiAuth:false});
  if(method!=='turn/start')return reply({});
  const turn={id:require('node:crypto').randomUUID()};
  reply({turn});
  const emit=(method,data)=>send({method,params:{threadId:thread.id,turnId:turn.id,...data}});
  emit('turn/started',{turn});
  const prompt=params.input?.map(i=>i.text).join('')||'';
  let text='fixture failed';
  try {
    const token=prompt.match(/本轮标识 ([a-f0-9-]{36})/)?.[1];
    if(token){
      const step=Number(prompt.match(/第 (\d+) \/?.*轮，最多/)?.[1]);
      log('text',step);
      const obs=JSON.parse(prompt.trim().split('\n').at(-1));
      const args=[{}, {action:'click',x:obs.controls[0]?.x,y:obs.controls[0]?.y},{action:'text',text:'通用验证'},
        {action:'click',x:obs.controls[1]?.x,y:obs.controls[1]?.y}];
      const answer=step===4?{done:obs.text.includes('通用验证 已确认')?'通用调用成功':'页面未更新'}:{input:args[step],purpose:'填写表单'};
      text=JSON.stringify({hmAction:token,...answer});
    } else if(prompt.includes('fixture-mcp')){
      const url=process.argv.find(a=>a.includes('.url=http'))?.split('.url=')[1];
      const mcp=async(method,params)=>{
        const result=await fetch(url,{method:'POST',headers:{authorization:'Bearer '+process.env.HARNESSMATE_SESSION_MCP_TOKEN,'content-type':'application/json'},
          body:JSON.stringify({jsonrpc:'2.0',method,params,id:1})});
        const json=await result.json();return json.result;
      };
      const {tools}=await mcp('tools/list',{});
      log('tools',tools.map(t=>t.name).join(','));
      const call=(suffix,input)=>mcp('tools/call',{name:tools.find(t=>t.name.endsWith(suffix)).name,arguments:input});
      const windows=prompt.includes('fixture-mcp-windows');
      const result=await call(windows?'computer_use':'web_use',{action:'snapshot'});
      const denied=await call(windows?'web_use':'computer_use',{action:'snapshot'});
      log('mcp',result?.content?.[0]?.text?.slice(0,120),!!denied?.isError);
      if(result?.content?.[0]?.text?.includes(windows?'Fixture button':'昵称')&&denied?.isError)text='MCP 调用成功';
    }
  } catch(e){log('error',e.message)}
  emit('item/completed',{item:{id:turn.id+'-1',type:'agentMessage',text}});
  emit('turn/completed',{turn:{...turn,status:'completed'}});
});
