#!/usr/bin/env python3
"""Browser-level checks for Skydive's standalone HM sandbox UI.

Run: python tests/ui-browser.py
Optional: SKYDIVE_UI_SCREENSHOT=/tmp/skydive-ui.png; CHROMIUM_EXECUTABLE=/path/to/chromium
Uses a synthetic HM bridge and a synthetic local window image; never logs in or controls a real app.
"""
import base64
import os
import shutil
from pathlib import Path
from playwright.sync_api import sync_playwright

HTML = (Path(__file__).resolve().parent.parent / "ui" / "index.html").as_uri()
WIDTH, HEIGHT = 1000, 640
BRIDGE = """
(() => {
const f=__FIXTURE__;
const QA=window.qa={requests:[],state:null,task:null,pendingTask:null,context:'parent-session',blocked:false,waitObserve:false,pendingObservations:[],failStop:false,waitStart:false,pendingStart:[],failPreview:false,modelFrame:false,annotation:false,callbacks:{},seq:0,otherBusy:false,imageTransport:'native_mcp',liveAvailable:false,waitLive:false,pendingLive:[],failLive:false,staticFrames:false,lastPreview:null,badDelta:false,cached:false,requestTimes:[],userGuides:[],overlayState:'unavailable',live:null,diagnostics:null,stream:null,receipt:null};
const target={id:'window:fixture',title:'Skydive Fixture · 窗口操作测试',app:'本地测试窗口',bounds:{x:40,y:60,width:1000,height:640}};
const actor={id:'cli-fixture',title:'测试 CLI · 专职视觉执行者',engine:'fixture',model:'fixture-vision'};
function session(state,mode,actorSessionId='parent-session'){
  return {id:QA.context,state,mode,targetId:target.id,targetTitle:target.title,actorSessionId,expiresAt:Date.now()+600000,leaseEpoch:1,modelFrameId:QA.modelFrame?'model:1':null,modelFrameWidth:1000,modelFrameHeight:640,modelBounds:target.bounds,modelObservedAt:QA.modelFrame?Date.now():null};
}
function status(){
 const s=QA.state?{...QA.state,overlayState:QA.overlayState,...(QA.stream?{stream:QA.stream}:{}),...(QA.receipt?{lastReceipt:QA.receipt}:{}),...(QA.live?{executionMode:'live',live:QA.live}:{}),modelFrameId:QA.modelFrame?'model:1':null,modelObservedAt:QA.modelFrame?Date.now():null}:null;
 return {ok:true,imageTransport:QA.imageTransport,liveCapability:{available:QA.liveAvailable,provider:'gemini-live',maxInputFps:1},metrics:{previewCaptures:QA.requestTimes.length,previewImages:QA.seq,previewUnchanged:QA.requestTimes.length-QA.seq,previewCaptureMs:25,modelObservations:QA.modelFrame?1:0,modelImages:QA.modelFrame?1:0,lastActionMs:42,lastPreflightMs:18,lastSettleMs:110,...QA.diagnostics},active:['active','awaiting_worker'].includes(s?.state),session:s,busy:QA.otherBusy,task:QA.task,pendingTask:QA.pendingTask,annotations:[...(QA.annotation?[{kind:'rect',source:'model',frameId:'model:1',x:200,y:170,width:350,height:110,text:'目标控件'}]:[]),...QA.userGuides]};
}
function frame(payload){
 QA.requestTimes.push(performance.now());
 if((QA.staticFrames||QA.cached||QA.badDelta)&&QA.lastPreview&&payload.sinceFrameId===QA.lastPreview.id){
   return {...status(),unchanged:true,cached:QA.cached,frameId:QA.badDelta?'illegal:frame':QA.lastPreview.id,targetId:target.id,bounds:target.bounds,capturedAt:Date.now()};
 }
 const next={id:'preview:'+(++QA.seq),leaseEpoch:1,targetId:target.id,width:WIDTH_PLACEHOLDER,height:HEIGHT_PLACEHOLDER,bounds:target.bounds,dataUrl:f,capturedAt:Date.now()};
 QA.lastPreview=next;return {...status(),frame:next};
}
window.harnessMate={
 theme:'dark',
 get session(){return QA.context?{id:QA.context}:null;},
 onContext(fn){QA.callbacks.context=fn;},onTheme(fn){QA.callbacks.theme=fn;},
 async sendToPlugin(p){
   QA.requests.push(JSON.parse(JSON.stringify(p)));
   switch(p.op){
   case 'list':return {ok:true,targets:[target]};
   case 'actors':return {ok:true,targets:[actor]};
   case 'status':return status();
   case 'resume':
   case 'start':
     if(QA.waitStart)return new Promise(resolve=>QA.pendingStart.push(()=>{QA.state=session('active',p.mode);QA.task=null;resolve(status());}));
     QA.state=session('active',p.mode);QA.task=null;return status();
   case 'delegate':
     QA.state=session('active',p.mode,'worker-session');QA.task={state:'running',requestId:'task:1',actorSessionId:'worker-session',objective:p.objective};QA.pendingTask=null;return status();
   case 'startLive':{
     if(QA.failLive)return {ok:false,error:{message:'fixture API error '+p.apiKey}};
     const start=()=>{QA.state=session('active',p.mode);QA.task=null;QA.live={state:'streaming',provider:'gemini-live',model:p.model,framesSent:0,framesSkipped:0,actions:0,modelImageUnderstanding:'unverified'};return status();};
     if(QA.waitLive)return new Promise(resolve=>QA.pendingLive.push(()=>resolve(start())));
     return start();
   }
   case 'steerLive':QA.live.lastText='已接收补充文字';return status();
   case 'cancelTask':QA.pendingTask=null;QA.task={requestId:p.requestId,state:'stopped'};return {ok:true,task:QA.task};
   case 'highlight':{
     const annotation={...p,id:'guide:1',source:'user',targetId:target.id,bounds:target.bounds,frameWidth:1000,frameHeight:640};delete annotation.op;
     QA.userGuides.push(annotation);QA.overlayState='active';return {...status(),annotation};
   }
   case 'clearGuide':QA.userGuides=[];QA.annotation=false;QA.overlayState='available';return status();
   case 'observe':
     if(QA.failPreview)return {ok:false,error:{code:'CAPTURE_FAILED',message:'fixture 捕获失败'}};
     const result=frame(p);
     if(QA.waitObserve)return new Promise(resolve=>QA.pendingObservations.push(()=>resolve(result)));
     return result;
   case 'stop':
     if(QA.failStop)return {ok:false,error:{code:'STOP_UNCONFIRMED',message:'fixture 停止未确认'}};
     QA.state=session('stopped',QA.state?.mode||'guide');if(QA.live)QA.live={...QA.live,state:'stopped'};QA.task=QA.task?{...QA.task,state:'stopped'}:null;return status();
   default:return {ok:false,error:'Unsupported operation'};
   }
 }
};
QA.changeContext=next=>{QA.context=next;QA.state=null;QA.task=null;QA.pendingTask=null;QA.callbacks.context(next?{id:next}:null);};
QA.resolveObserve=()=>QA.pendingObservations.splice(0).forEach(fn=>fn());
QA.resolveStart=()=>QA.pendingStart.splice(0).forEach(fn=>fn());
QA.resolveLive=()=>QA.pendingLive.splice(0).forEach(fn=>fn());
})();
""".replace("WIDTH_PLACEHOLDER", str(WIDTH)).replace("HEIGHT_PLACEHOLDER", str(HEIGHT))

def fixture_image(browser):
    page=browser.new_page(viewport={"width":WIDTH,"height":HEIGHT},device_scale_factor=1)
    page.set_content("""<!doctype html><style>
    *{box-sizing:border-box}body{margin:0;background:#f3f5f7;color:#263341;font:16px system-ui,sans-serif}
    header{height:48px;display:flex;align-items:center;justify-content:space-between;padding:0 20px;background:#fff;border-bottom:1px solid #e0e6e9;font-size:13px;font-weight:650}
    main{display:grid;grid-template-columns:200px 1fr;height:592px}
    aside{background:#e8edf0;padding:25px 18px;color:#687784;font-size:13px}
    section{padding:37px 42px}.caption{font-size:12px;color:#8996a0;font-weight:700;letter-spacing:.12em}
    h1{font-size:28px;margin:7px 0 30px}.box{padding:25px;background:white;border:1px solid #dce3e8;border-radius:12px}
    label{font-size:13px;font-weight:650}input{margin:8px 0 26px;padding:14px;width:100%;border:1px solid #c7d4dc;border-radius:8px;font:15px system-ui}
    button{background:#0c8065;color:white;border:0;border-radius:8px;padding:13px 26px;font:600 14px system-ui}
    .line{margin:18px 0 30px;background:white;border:1px solid #dce3e8;padding:13px;border-radius:6px;color:#537276}
    </style><header>▣　Skydive Fixture <span>—　□　×</span></header><main><aside><strong>测试窗口</strong><p class="line">操作验证</p><p>窗口身份</p><p>原子操作</p><p>模型回执</p></aside><section><div class="caption">LOCAL TEST / SCENE 01</div><h1>桌面操作验证</h1><div class="box"><label>输入测试</label><input value="Hello, HarnessMate!"><label>验证选项</label><p><input type="checkbox" checked style="width:auto;margin:0 8px 14px 0">已选择校验项</p><button>确认测试</button></div><p class="line">●　这是本地合成测试图像，不含真实账户或私人内容。</p></section></main>""")
    encoded=base64.b64encode(page.screenshot()).decode()
    page.close()
    return "data:image/png;base64,"+encoded

def wait(page, predicate):
    page.wait_for_function(predicate, timeout=10000)

def reqs(page, op):
    return page.evaluate("(op)=>qa.requests.filter(x=>x.op===op)",op)

def make_page(browser,image,viewport=(1260,900)):
    page=browser.new_page(viewport={"width":viewport[0],"height":viewport[1]},device_scale_factor=1)
    page.errors=[]
    page.on("pageerror", lambda exc: page.errors.append(str(exc)))
    page.add_init_script(BRIDGE.replace("__FIXTURE__",repr(image)))
    page.goto(HTML,wait_until="load")
    wait(page,"document.querySelector('#target option[value=\"window:fixture\"]')")
    return page

def select_and_authorize(page,control=False,dedicated=False):
    page.locator("#target").select_option("window:fixture")
    if control: page.locator("#control").check()
    if dedicated:
        page.locator("#actor").select_option("cli-fixture")
        page.locator("#objective").fill("验证测试窗口填写成功")
    assert page.locator("#start").is_disabled()
    page.locator("#consent").check()
    assert page.locator("#start").is_enabled()
    page.locator("#start").click()

def run(browser):
    image=fixture_image(browser)
    page=make_page(browser,image)
    assert not reqs(page,"observe") and not reqs(page,"start"),"initial view must not capture/authorize"
    select_and_authorize(page)
    wait(page,"!document.getElementById('image-layer').hidden")
    assert reqs(page,"start")==[{"op":"start","targetId":"window:fixture","mode":"guide"}]
    assert "暂无有效模型帧" in page.locator("#model-observed").inner_text()
    assert "1000 × 640" in page.locator("#resolution").inner_text()
    assert page.locator("#target").is_disabled()
    # Screen preview does not count as an actual model observation.
    page.evaluate("qa.modelFrame=true;qa.annotation=true")
    wait(page,"document.querySelector('.annotation')!==null")
    assert ":" in page.locator("#model-observed").inner_text()
    screenshot=os.environ.get("SKYDIVE_UI_SCREENSHOT")
    if screenshot:page.screenshot(path=screenshot,full_page=True)
    # User preview pause does not revoke the active operation; it clears all pixels.
    page.locator("#preview-toggle").click()
    wait(page,"document.getElementById('image-layer').hidden")
    count=len(reqs(page,"observe"))
    page.wait_for_timeout(1850)
    assert len(reqs(page,"observe"))==count
    assert "预览暂停" in page.locator("#global-state").inner_text()
    assert not reqs(page,"stop")
    page.locator("#preview-toggle").click()
    wait(page,"!document.getElementById('image-layer').hidden")
    # A slow in-flight observe must not prevent Stop from being sent or make a
    # stopped preview reappear when its old response arrives.
    page.evaluate("qa.waitObserve=true")
    wait(page,"qa.pendingObservations.length===1")
    page.locator("#stop").click()
    wait(page,"qa.requests.some(x=>x.op==='stop') && document.getElementById('image-layer').hidden")
    page.evaluate("qa.resolveObserve()")
    page.wait_for_timeout(1000)
    assert page.locator("#image-layer").is_hidden()
    assert page.locator("#frame").get_attribute("src") is None
    assert page.locator("#start").is_disabled(),"must reauthorize after stop"
    assert not page.errors,page.errors
    page.close()

    page=make_page(browser,image)
    select_and_authorize(page,control=True,dedicated=True)
    wait(page,"!document.getElementById('image-layer').hidden")
    assert reqs(page,"delegate")==[{"op":"delegate","targetId":"window:fixture","mode":"control","objective":"验证测试窗口填写成功","targetInstanceId":"cli-fixture","model":"fixture-vision"}]
    assert not reqs(page,"start"),"don't authorize parent before dedicated worker"
    assert "执行中" in page.locator("#task-state").inner_text()
    assert "授权控制" in page.locator("#metric-mode").inner_text()
    # New metrics come from the broker, not inferred from UI refresh or receipt.
    page.locator(".metric-panel summary").click()
    assert page.locator("#stat-native-hits").inner_text()=="—"
    assert page.locator("#stat-atomic").inner_text()=="—"
    assert "不主动向模型推视频" in page.locator("#model-lane-detail").inner_text()
    page.evaluate("""qa.stream={active:true,targetFps:8,captured:48,dropped:5,pushContextFrames:false,captureMs:7,encodeMs:3,ageMs:20};
    qa.diagnostics={nativeConditionalHits:6,nativeImageBytesAvoided:1048576,atomicActions:3,atomicStaleRejects:2,lastNativeActionMs:9};
    qa.receipt={actionId:'applied:fixture',kind:'click',state:'applied',point:{x:42,y:30},targetId:'window:fixture',frameWidth:1000,frameHeight:640,appliedAt:Date.now(),observedFrameId:'model:post',settling:'changed_stable'}""")
    wait(page,"document.getElementById('stat-native-hits').innerText==='6 次'")
    assert page.locator("#stat-native-bytes").inner_text()=="1.0 MB"
    assert page.locator("#stat-atomic").inner_text()=="3 次"
    assert page.locator("#stat-atomic-rejects").inner_text()=="2 次"
    assert "本地连续采集" in page.locator("#capture-lane").inner_text()
    assert "已采 48 帧" in page.locator("#capture-lane-detail").inner_text()
    assert "输入已派发" in page.locator("#action-lane").inner_text()
    assert "应用效果未确认" in page.locator("#receipt-detail").inner_text()
    d=page.locator("#action-lane-detail").inner_text()
    assert all(x in d for x in ["原子派发 3 次 / 拒绝 2 次","前检 18ms","实际输入 9ms","派发总耗时 42ms","后置观察 110ms"]),d
    page.evaluate("qa.receipt={actionId:'reject:fixture',kind:'click',state:'rejected',error:'STALE_FRAME'};qa.diagnostics.atomicStaleRejects=3")
    wait(page,"document.getElementById('stat-atomic-rejects').innerText==='3 次'")
    assert "未输入" in page.locator("#action-lane").inner_text()
    assert "实际输入 —" in page.locator("#action-lane-detail").inner_text()
    assert "派发总耗时 —" in page.locator("#action-lane-detail").inner_text()
    page.locator(".metric-panel summary").click()
    page.evaluate("qa.failStop=true")
    page.locator("#stop").click()
    wait(page,"document.getElementById('global-state').innerText==='停止未确认'")
    assert page.locator("#image-layer").is_hidden() and page.locator("#start").is_disabled()
    page.evaluate("qa.failStop=false")
    page.locator("#stop").click()
    wait(page,"document.getElementById('global-state').innerText!=='停止未确认'")
    assert not page.errors,page.errors
    page.close()

    page=make_page(browser,image,viewport=(360,850))
    # A model proposal must never be sent/authorized on mere receipt.
    page.evaluate("""qa.pendingTask={requestId:'req:7',objective:'检查按钮是否存在',targetInstanceId:'cli-fixture',model:'fixture-vision',state:'pending'};qa.task=qa.pendingTask;""")
    wait(page,"!document.getElementById('pending-box').hidden")
    assert not reqs(page,"delegate")
    page.locator("#adopt-pending").click()
    assert page.locator("#actor").input_value()=="cli-fixture"
    assert page.locator("#objective").input_value()=="检查按钮是否存在"
    assert page.locator("#objective").get_attribute("readonly") is not None
    page.locator("#target").select_option("window:fixture")
    assert page.locator("#start").is_disabled()
    page.locator("#consent").check();page.locator("#start").click()
    wait(page,"!document.getElementById('image-layer').hidden")
    assert reqs(page,"delegate")[0]["requestId"]=="req:7"
    # Explicit theme control, compact layout, no horizontal overflow.
    page.evaluate("qa.callbacks.theme('light')")
    assert page.locator("html").get_attribute("data-theme")=="light"
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    assert page.locator("#top-stop").is_visible() and page.locator("#top-stop").bounding_box()["y"] < 200
    # Context switch while a preview RPC is outstanding cannot leak old pixels.
    page.evaluate("qa.waitObserve=true")
    wait(page,"qa.pendingObservations.length===1")
    page.evaluate("qa.changeContext('another-session');qa.resolveObserve()")
    page.wait_for_timeout(800)
    assert page.locator("#image-layer").is_hidden()
    assert page.locator("#frame").get_attribute("src") is None
    assert len(reqs(page,"delegate"))==1
    assert not page.errors,page.errors
    page.close()

    page=make_page(browser,image)
    select_and_authorize(page)
    wait(page,"!document.getElementById('image-layer').hidden")
    # Use the browser's visibility event with controlled visibility, not a screenshot background tab.
    page.evaluate("Object.defineProperty(document,'hidden',{configurable:true,value:true});document.dispatchEvent(new Event('visibilitychange'))")
    wait(page,"document.getElementById('image-layer').hidden")
    count=len(reqs(page,"observe"))
    page.wait_for_timeout(1800)
    assert len(reqs(page,"observe"))==count
    page.evaluate("Object.defineProperty(document,'hidden',{configurable:true,value:false});document.dispatchEvent(new Event('visibilitychange'))")
    wait(page,"!document.getElementById('image-layer').hidden")
    assert len(reqs(page,"start"))==1,"visible resumes viewing, never reauthorizes"
    page.evaluate("qa.failPreview=true")
    wait(page,"document.getElementById('image-layer').hidden")
    assert "预览失败" in page.locator("#status").inner_text()
    assert not page.errors,page.errors
    page.close()
    # A pending request can be explicitly rejected without creating a lease.
    page=make_page(browser,image)
    page.evaluate("""qa.pendingTask={requestId:'req:deny',objective:'等待审核',targetInstanceId:'cli-fixture',state:'pending'};qa.task=qa.pendingTask;""")
    wait(page,"!document.getElementById('pending-box').hidden")
    page.locator("#adopt-pending").click()
    page.locator("#reject-pending").click()
    wait(page,"document.getElementById('pending-box').hidden")
    assert reqs(page,"cancelTask")==[{"op":"cancelTask","requestId":"req:deny"}]
    assert not reqs(page,"start") and not reqs(page,"delegate")
    assert page.locator("#objective").get_attribute("readonly") is None
    assert not page.errors,page.errors
    page.close()
    # Stop during a delayed authorization. Even an invalid late success must not
    # make a screenshot appear; the UI reconciles with a second scoped Stop.
    page=make_page(browser,image)
    page.evaluate("qa.waitStart=true")
    select_and_authorize(page)
    wait(page,"qa.pendingStart.length===1")
    page.locator("#top-stop").click()
    wait(page,"qa.requests.filter(x=>x.op==='stop').length===1")
    page.evaluate("qa.resolveStart()")
    wait(page,"qa.requests.filter(x=>x.op==='stop').length===2")
    assert page.locator("#image-layer").is_hidden()
    assert page.locator("#frame").get_attribute("src") is None
    assert not reqs(page,"observe") and not page.errors
    page.close()
    # Old hosts without native image tool results must not permit control.
    page=make_page(browser,image)
    page.evaluate("qa.imageTransport='unavailable'")
    wait(page,"document.getElementById('transport-note').innerText.includes('旧宿主')")
    assert page.locator("#control").is_disabled()
    assert "图片通道不可用" in page.locator("#model-observed").inner_text()
    select_and_authorize(page)
    wait(page,"!document.getElementById('image-layer').hidden")
    assert reqs(page,"start")[0]["mode"]=="guide"
    assert not page.errors,page.errors
    page.close()
    # Adaptive preview: actual 230ms active target, single in-flight request,
    # same-ID delta avoids image retransmission and eventually drops to idle rate.
    page=make_page(browser,image)
    select_and_authorize(page)
    wait(page,"qa.requestTimes.length>=7")
    intervals=page.evaluate("qa.requestTimes.slice(1,7).map((t,i)=>t-qa.requestTimes[i])")
    median=sorted(intervals)[len(intervals)//2]
    assert 100<median<900,intervals
    assert reqs(page,"observe")[1].get("sinceFrameId","").startswith("preview:")
    page.evaluate("qa.staticFrames=true")
    wait(page,"parseInt(document.getElementById('stat-saved').textContent)>=5")
    assert "静止" in page.locator("#preview-badge").inner_text()
    assert "800" in page.locator("#stat-interval").text_content() or "1200" in page.locator("#stat-interval").text_content()
    first_id=page.evaluate("qa.lastPreview.id")
    page.evaluate("qa.waitObserve=true")
    wait(page,"qa.pendingObservations.length===1")
    page.wait_for_timeout(600)
    assert page.evaluate("qa.pendingObservations.length")==1
    assert page.locator("#image-layer").is_visible(), "no blank flicker while next frame awaits"
    page.evaluate("qa.waitObserve=false;qa.resolveObserve();qa.cached=true")
    wait(page,"document.getElementById('preview-badge').innerText.includes('最近画面')")
    assert page.locator("#mark-toggle").is_disabled()
    page.evaluate("qa.cached=false;qa.badDelta=true")
    wait(page,"document.getElementById('image-layer').hidden")
    assert not page.errors,page.errors
    page.close()
    print("Adaptive preview sample: median active RPC interval %.0f ms; repeated-frame delta and single-flight verified." % median)

    # User annotations and ROI: choose a letterboxed location, explicitly
    # publish the point; a local crop must not send any action or image request.
    page=make_page(browser,image)
    page.evaluate("qa.staticFrames=true")
    select_and_authorize(page)
    wait(page,"!document.getElementById('image-layer').hidden")
    page.locator("#mark-toggle").click()
    wait(page,"!document.getElementById('guide-toolbar').hidden")
    def point_at(x,y):
        box=page.locator("#stage").bounding_box()
        scale=min(box["width"]/WIDTH,box["height"]/HEIGHT)
        return (box["x"]+(box["width"]-WIDTH*scale)/2+x*scale,box["y"]+(box["height"]-HEIGHT*scale)/2+y*scale)
    px,py=point_at(240,180);page.mouse.click(px+1,py+1)
    page.locator("#guide-text").fill("这是用户指针")
    assert not reqs(page,"highlight")
    page.locator("#publish-guide").click()
    wait(page,"document.querySelector('.annotation.user')!==null")
    payload=reqs(page,"highlight")[0]
    assert payload["kind"]=="point" and abs(payload["x"]-240)<=2 and abs(payload["y"]-180)<=2
    assert payload["frameId"].startswith("preview:")
    assert "桌面标注中" in page.locator("#overlay-badge").inner_text()
    wait(page,"!document.getElementById('mark-toggle').disabled")
    page.locator("#mark-toggle").click()
    wait(page,"!document.getElementById('guide-toolbar').hidden")
    page.locator("#clear-guide").click()
    wait(page,"document.querySelector('.annotation.user')===null")
    assert reqs(page,"clearGuide")==[{"op":"clearGuide"}]
    page.locator("#mark-roi").click()
    px,py=point_at(250,230);qx,qy=point_at(600,400)
    page.mouse.move(px,py);page.mouse.down();page.mouse.move(qx,qy,steps=4);page.mouse.up()
    page.locator("#publish-guide").click()
    wait(page,"!document.getElementById('roi-box').hidden")
    assert page.locator("#roi-canvas").evaluate("(c)=>c.width>100 && c.getContext('2d').getImageData(0,0,1,1).data[3]>0")
    assert len(reqs(page,"highlight"))==1, "ROI is strictly local; must not publish another native/model mark"
    assert "不向模型传图" in page.locator("#roi-caption").inner_text()
    page.locator("#top-stop").click()
    wait(page,"document.getElementById('roi-box').hidden")
    assert page.locator("#roi-canvas").evaluate("(c)=>c.width===1 && c.height===1")
    assert page.locator("#buffer-frame").get_attribute("src") is None
    assert not page.errors,page.errors
    page.close()

    # Independent optional Live route: normal CLI is still the default,
    # even on a host with Live enabled; native MCP transport is not needed
    # for the separate authorized stream route. No real credentials or provider.
    page=make_page(browser,image)
    page.evaluate("qa.liveAvailable=true;qa.imageTransport='unavailable';qa.waitLive=true")
    wait(page,"!document.querySelector('#actor option[value=__hm_skydive_gemini_live__]').disabled")
    assert page.locator("#actor").input_value()=="" and page.locator("#live-settings").is_hidden()
    assert page.locator("#control").is_disabled()
    page.locator("#actor").select_option("__hm_skydive_gemini_live__")
    assert page.locator("#live-settings").is_visible() and page.locator("#control").is_enabled()
    assert page.locator("#live-key").get_attribute("type")=="password"
    page.locator("#target").select_option("window:fixture")
    page.locator("#control").check()
    page.locator("#live-model").fill("fixture-live-model")
    page.locator("#objective").fill("验证连续观察测试")
    page.locator("#live-key").fill("fixture-not-a-real-key")
    assert page.locator("#start").is_disabled()
    assert not reqs(page,"startLive")
    page.locator("#consent").check();page.locator("#start").click()
    wait(page,"qa.pendingLive.length===1")
    assert page.locator("#live-key").input_value()=="" and "fixture-not-a-real-key" not in page.locator("body").inner_text()
    assert reqs(page,"startLive")==[{"op":"startLive","targetId":"window:fixture","mode":"control","provider":"gemini-live","model":"fixture-live-model","apiKey":"fixture-not-a-real-key","objective":"验证连续观察测试","consent":True}]
    assert not reqs(page,"start") and not reqs(page,"delegate")
    page.evaluate("qa.resolveLive()")
    wait(page,"!document.getElementById('image-layer').hidden")
    assert "实际发送 0 帧" in page.locator("#model-lane-detail").inner_text()
    page.evaluate("qa.live.framesSent=2;qa.live.framesSkipped=3;qa.live.lastFrameSentAt=Date.now();qa.stream={active:true,targetFps:8,captured:48,dropped:3,pushContextFrames:true}")
    wait(page,"document.getElementById('model-lane-detail').innerText.includes('实际发送 2 帧')")
    assert "已采 48 帧" in page.locator("#capture-lane-detail").inner_text()
    assert "原生上下文图像推送已开启" in page.locator("#stat-explain").text_content()
    assert "实际发送 48 帧" not in page.locator("#model-lane-detail").inner_text()
    assert "未验证" in page.locator("#model-lane-detail").inner_text()
    assert "传输完成" in page.locator("#model-observed-sub").inner_text()
    assert "115帧" in page.locator("#live-limit").inner_text()
    page.locator("#steer-text").fill("核对当前测试结果")
    assert not reqs(page,"steerLive")
    page.locator("#steer-send").click()
    wait(page,"document.getElementById('live-text').innerText.includes('已接收补充文字')")
    assert reqs(page,"steerLive")==[{"op":"steerLive","text":"核对当前测试结果"}]
    assert page.locator("#steer-text").input_value()==""
    live_screenshot=os.environ.get("SKYDIVE_LIVE_UI_SCREENSHOT")
    if live_screenshot:page.screenshot(path=live_screenshot,full_page=True)
    page.locator("#top-stop").click()
    wait(page,"document.getElementById('image-layer').hidden")
    assert page.locator("#live-key").input_value()=="" and not page.errors,page.errors
    page.close()

    # The UI never reflects a provider error containing a draft credential.
    page=make_page(browser,image)
    page.evaluate("qa.liveAvailable=true;qa.failLive=true")
    wait(page,"!document.querySelector('#actor option[value=__hm_skydive_gemini_live__]').disabled")
    page.locator("#actor").select_option("__hm_skydive_gemini_live__")
    page.locator("#target").select_option("window:fixture")
    page.locator("#live-model").fill("fixture-live-model")
    page.locator("#objective").fill("只验证错误处理")
    page.locator("#live-key").fill("fixture-secret-error-123")
    page.locator("#consent").check();page.locator("#start").click()
    wait(page,"document.getElementById('status').innerText.includes('实时连接未建立')")
    assert "fixture-secret-error-123" not in page.locator("body").inner_text()
    assert page.locator("#live-key").input_value()=="" and not page.errors
    page.close()
    print("PASS: 11 browser flows; explicit authorization, guide/control delegation, independent model observation, circle annotation, Stop race/retry, context isolation, visibility, light theme and compact width.")

if __name__=="__main__":
    executable=os.environ.get("CHROMIUM_EXECUTABLE") or shutil.which("chromium") or shutil.which("google-chrome")
    if not executable: raise SystemExit("Chromium executable unavailable")
    with sync_playwright() as p:
        browser=p.chromium.launch(headless=True,executable_path=executable)
        try: run(browser)
        finally: browser.close()
