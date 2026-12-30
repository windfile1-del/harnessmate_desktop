import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { check, string } from './store.mjs'

export function origin(raw) {
  const u=new URL(string(raw,2048))
  check(!u.username && !u.password && (u.protocol==='https:' ||
    (u.protocol==='http:' && ['127.0.0.1','localhost','[::1]'].includes(u.hostname))), '仅支持 HTTPS 站点和显式指定的本地测试站点')
  return u.origin
}
function executable() {
  const paths=[process.env.HM_AGENT_BROWSER,
    ...[process.env.PROGRAMFILES,process.env['PROGRAMFILES(X86)'],process.env.LOCALAPPDATA]
      .filter(Boolean).flatMap(dir=>['Microsoft/Edge/Application/msedge.exe','Google/Chrome/Application/chrome.exe'].map(s=>join(dir,s))),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome','/usr/bin/chromium','/usr/bin/google-chrome']
  const exe=paths.find(path=>path && existsSync(path))
  check(exe,'找不到 Chrome 或 Edge，可设置 HM_AGENT_BROWSER 为可执行文件绝对路径')
  return exe
}

// Use Chrome's inherited pipe. No debugger port, user profile or page-supplied
// script is exposed to the assistant. All page actions are fixed operations.
function pipe(child,origins) {
  let id=0,buffer='',ended=false
  const pending=new Map()
  function closed(){
    ended=true
    for(const p of pending.values())p.reject(Error('专属浏览器已关闭，检查系统沙箱与浏览器路径'))
    pending.clear()
  }
  child.on('error',closed).on('exit',closed)
  const input=child.stdio[3],output=child.stdio[4]
  input.on('error',closed)
  output.setEncoding('utf8')
  output.on('error',closed).on('end',closed).on('data',part=>{
    buffer+=part
    if(buffer.length>16e6){child.kill();return}
    for(let i;(i=buffer.indexOf('\0'))>=0;) {
      const msg=buffer.slice(0,i)
      buffer=buffer.slice(i+1)
      let data
      try{data=JSON.parse(msg)}catch{continue}
      if(data.method==='Fetch.requestPaused') {
        const {requestId,request}=data.params
        let yes=false
        try{yes=origins.includes(origin(request.url))}catch{}
        send(yes?'Fetch.continueRequest':'Fetch.failRequest',
          yes?{requestId}:{requestId,errorReason:'BlockedByClient'},data.sessionId).catch(()=>{})
      }
      const p=pending.get(data.id)
      if(!p)continue
      pending.delete(data.id)
      if(data.error)p.reject(Error(data.error.message))
      else p.resolve(data.result)
    }
  })
  function send(method,params={},sessionId){
    return new Promise((resolve,reject)=>{
      if(ended)return reject(Error('浏览器连接已断开'))
      const seq=++id
      const t=setTimeout(()=>{pending.delete(seq);reject(Error('浏览器操作超时'))},15000)
      pending.set(seq,{resolve:r=>{clearTimeout(t);resolve(r)},reject:e=>{clearTimeout(t);reject(e)}})
      input.write(JSON.stringify({id:seq,method,params,sessionId})+'\0')
    })
  }
  return send
}
function pageAction(op,index,origins){
  if(!origins.includes(location.origin))throw Error('当前页面未授权')
  const nodes=[...document.querySelectorAll('a[href],button,input,textarea,[contenteditable=true],[role=button],select')]
    .filter(e=>e.getClientRects().length && !e.disabled && !['file','password','hidden'].includes(e.type)).slice(0,120)
  if(op==='read')return {
    url:location.origin+location.pathname,title:document.title.slice(0,180),
    controls:nodes.map((e,i)=>[i,e.tagName,(e.innerText||e.ariaLabel||e.placeholder||e.name||e.type||'').slice(0,65)]),
    text:document.body.innerText.slice(0,5500)
  }
  if(op==='scroll'){window.scrollBy(0,innerHeight*.8);return true}
  const el=nodes[index]
  if(!el)throw Error('找不到控件，请重新读取')
  el.scrollIntoView({block:'center'})
  if(op==='click') {
    if(el.tagName==='A')el.target='_self'
    el.click()
  } else {
    if(!el.matches('input:not([type=password]):not([type=file]),textarea,[contenteditable=true]'))throw Error('非可输入控件')
    el.focus()
    if(document.activeElement!==el)throw Error('无法聚焦')
    if(op==='type')el.select?.()
  }
  return true
}
const delay=ms=>new Promise(r=>setTimeout(r,ms))
export class Browser {
  constructor(){this.busy=false}
  async launch(origins) {
    const exe=executable()
    const dir=mkdtempSync(join(tmpdir(),'hm-mate-'))
    const args=['--user-data-dir='+dir,'--remote-debugging-pipe','--no-first-run','--no-default-browser-check',
      '--disable-background-networking','--disable-sync','--disable-extensions','--disable-default-apps','--disable-save-password-bubble',
      ...(process.platform==='linux'&&!process.env.DISPLAY&&!process.env.WAYLAND_DISPLAY?['--headless=new']:[]),'about:blank']
    const child=spawn(exe,args,{stdio:['ignore','ignore','ignore','pipe','pipe']})
    this.child=child
    const cleanup=()=>{
      if(this.child===child){this.child=null;this.command=null}
      setTimeout(()=>{try{rmSync(dir,{recursive:true,force:true,maxRetries:3})}catch{}},500).unref()
    }
    child.once('exit',cleanup).once('error',cleanup)
    const send=pipe(child,origins)
    this.send=send
    await send('Browser.setDownloadBehavior',{behavior:'deny'})
    const {targetInfos}=await send('Target.getTargets')
    const targetId=targetInfos.find(t=>t.type==='page'&&t.url==='about:blank')?.targetId ||
      (await send('Target.createTarget',{url:'about:blank'})).targetId
    const {sessionId}=await send('Target.attachToTarget',{targetId,flatten:true})
    const command=(method,args)=>send(method,args,sessionId)
    await command('Fetch.enable',{patterns:[{urlPattern:'*'}]})
    await command('Page.enable')
    await command('Network.setBypassServiceWorker',{bypass:true})
    check(this.child===child,'浏览器已停止')
    this.command=command
  }
  close(){
    clearTimeout(this.idle)
    const child=this.child
    this.child=null
    this.command=null
    if(child) {
      this.send('Browser.close').catch(()=>{})
      setTimeout(()=>{if(child.exitCode===null)child.kill()},1200).unref()
    }
  }
  async act({op,url,index,text},origins) {
    check(!this.busy,'浏览器正在执行操作')
    check(['open','read','click','type','enter','back','scroll'].includes(op),'未知操作')
    if(op==='open')check(origins.includes(origin(url)),'此站点未授权')
    if(['click','type','enter'].includes(op))check(Number.isInteger(index)&&index>=0&&index<120,'控件序号无效')
    this.busy=true
    clearTimeout(this.idle)
    try {
      if(!this.command) {
        check(op==='open','请先打开网址')
        try{await this.launch(origins)}catch(e){this.close();throw e}
      }
      const cmd=this.command
      const evaluate=async action=>{
        const expression='('+pageAction.toString()+')('+[action,index??null,origins].map(x=>JSON.stringify(x)).join(',')+')'
        const result=await cmd('Runtime.evaluate',{expression,returnByValue:true,timeout:3000})
        check(!result.exceptionDetails,'当前页面不在授权范围、尚未就绪或控件不可用')
        return result.result.value
      }
      if(op==='open') {
        const r=await cmd('Page.navigate',{url})
        check(!r.errorText,'无法访问 · '+r.errorText)
      } else if(op==='back') {
        const {entries,currentIndex}=await cmd('Page.getNavigationHistory')
        const entry=entries[currentIndex-1]
        check(entry&&origins.includes(origin(entry.url)),'没有可返回页面')
        await cmd('Page.navigateToHistoryEntry',{entryId:entry.id})
      } else if(op!=='read') {
        await evaluate(op)
        if(op==='type')await cmd('Input.insertText',{text:string(text,1500)})
        if(op==='enter')for(const type of ['keyDown','keyUp'])await cmd('Input.dispatchKeyEvent',{type,key:'Enter',code:'Enter',windowsVirtualKeyCode:13,text:type==='keyDown'?'\r':''})
      }
      if(op!=='read')await delay(550)
      const snapshot=await evaluate('read')
      return JSON.stringify(snapshot)
    } finally {
      this.busy=false
      this.idle=setTimeout(()=>this.close(),15*60*1000)
      this.idle.unref()
    }
  }
}
