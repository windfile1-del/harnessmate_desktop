export function apply(ctx) {
  const version = '1.0.0';
  const info = { layoutId:'hm.plugin.v10-html-native', name:'Blue V10 原样工作台', version,
    description:'独立 V10 HTML 视图，无旧版工作台或嵌入式前端。', supportsHotSwap:true, requiresRestartOnSwitch:false,
    regions:[{id:'stage',title:'主工作区',placements:['primary','tab']},
      {id:'sidebar',title:'项目与会话',placements:['side']},{id:'inspector',title:'会话工具',placements:['drawer','side']}] };
  ctx.provide('application.view.v1',{
    getInfo:async()=>({ok:true,value:{info}}),
    readLayoutState:async()=>({ok:true,value:{state:{}}}),
    writeLayoutState:async()=>({ok:false,error:{code:'E_NOT_SUPPORTED',message:'V10 使用自己的渲染器偏好。'}}),
  },{version});
}
