const fields = {
  snapshot: [], move: ['x','y'], click: ['x','y'], wheel: ['x','y','deltaY'],
  key: ['key'], text: ['text'], navigate: ['url'], back: [], forward: [], reload: [],
};
const keys = ['Enter','Escape','Tab','Backspace','Delete','Left','Right','Up','Down','PageUp','PageDown','Home','End'];
const labels = {snapshot:'读取界面',click:'单击',move:'移动',wheel:'滚动',key:'按键',text:'输入文字',navigate:'打开网页',back:'后退',forward:'前进',reload:'刷新'};
export function schema(browser) {
  const coordinate = {type:'integer',minimum:0,maximum:32767};
  return {type:'object',required:['action'],additionalProperties:false,properties:{
    action:{type:'string',enum:Object.keys(fields).slice(0,browser?10:6)},
    x:coordinate,y:coordinate,deltaY:{type:'integer',minimum:-2000,maximum:2000},
    key:{type:'string',enum:keys},text:{type:'string',minLength:1,maxLength:1200},
    ...(browser?{url:{type:'string',maxLength:2048}}:{}),
  }};
}
export function validate(input,browser) {
  const action = input?.action;
  if (!schema(browser).properties.action.enum.includes(action)) throw Error('不支持此操作');
  const required = fields[action];
  if (Object.keys(input).some(k=>k!=='action'&&!required.includes(k))) throw Error('多余参数');
  for (const k of required) {
    const v = input[k];
    if (k==='url') {
      if (typeof v!=='string'||v.length>2048) throw Error('网址无效');
      const url = new URL(v);
      if (!['http:','https:'].includes(url.protocol)||url.username||url.password) throw Error('只允许无内嵌凭据的 HTTP(S) 网址');
    } else if (k==='text') {
      if (typeof v!=='string'||!v.length||v.length>1200||/[\u0000-\u001f\u007f]/.test(v)) throw Error('文字须在 1200 字以内，换行请单独按 Enter');
    } else if (k==='key') {
      if (!keys.includes(v)) throw Error('不支持该按键');
    } else if (!Number.isInteger(v)||(k==='deltaY'?Math.abs(v)>2000:v<0||v>32767)) throw Error('坐标或滚动值无效');
  }
  return input;
}
