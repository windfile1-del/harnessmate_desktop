export function apply(ctx){
  const probe=()=>({binaryPath:null,version:'1.0',health:'ready',models:[{id:'fixture',displayName:'Fixture',isDefault:true}]});
  ctx.harnesses.registerDriver({
    driverId:'plain-fixture',displayName:'纯文本测试引擎',description:'No MCP, no vision',protocolLabel:'text',
    capabilities:{streaming:false,interactiveApproval:false,reasoningEfforts:[],permissionModes:['manual','auto'],sessionResume:false,sessionFork:false,imageInput:false,subagents:false},
    probe,probePassive:probe,
    createSession(config){
      if(config.pluginMcp)throw Error('Unexpected MCP');
      const listeners=new Set();
      return {
        nativeSessionId:null,
        onEvent(fn){listeners.add(fn);return ()=>listeners.delete(fn)},
        async sendTurn({turnId,text}){
          const emit=(type,args)=>{for(const fn of listeners)fn({type,turnId,...args})};
          emit('turn.started');
          emit('thinking.delta',{text:'核对所选控件'});
          const token=text.match(/本轮标识 ([a-f0-9-]{36})/)?.[1];
          const step=Number(text.match(/第 (\d+) \/?.*轮，最多/)?.[1]);
          const obs=JSON.parse(text.trim().split('\n').at(-1));
          const click=n=>({action:'click',x:obs.controls[n].x,y:obs.controls[n].y});
          let answer;
          if(text.includes('查找测试按钮')){
            if(step===1)answer={input:{action:'snapshot'}};
            else answer={done:obs.controls.some(c=>c.label==='Fixture button')?'窗口读取成功':'缺少控件'};
          } else if(step===4){
            answer={done:obs.text.includes('通用验证 已确认')?'通用调用成功':'页面未更新'};
          } else answer={input:step===2?{action:'text',text:'通用验证'}:click(step===1?0:1),purpose:'填写表单'};
          emit('message.assistant.completed',{text:JSON.stringify({hmAction:token,...answer})});
          emit('turn.completed',{stopReason:'end_turn'});
        },
        async interrupt(){},async resolveApproval(){},async dispose(){listeners.clear()},
      };
    },
  });
}
