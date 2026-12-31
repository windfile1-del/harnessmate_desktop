#!/usr/bin/env python3
"""Real slot + broker integration, using the same Chromium test UI.

Only the capture driver is a synthetic image fixture; no desktop input,
real model subscription, API key, or provider connection is used.
"""
import importlib.util
import json
import os
import shutil
import subprocess
import threading
import sys
from pathlib import Path
from playwright.sync_api import sync_playwright

sys.dont_write_bytecode=True
HERE=Path(__file__).resolve().parent
spec=importlib.util.spec_from_file_location("ui_browser", HERE/"ui-browser.py")
ui=importlib.util.module_from_spec(spec)
spec.loader.exec_module(ui)

def run(browser):
    image=ui.fixture_image(browser)
    proc=subprocess.Popen([shutil.which("node") or "node",str(HERE/"ui-plugin-harness.mjs")],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True,bufsize=1)
    lock=threading.Lock()
    def rpc(value):
        with lock:
            proc.stdin.write(json.dumps(value,ensure_ascii=False)+"\n");proc.stdin.flush()
            line=proc.stdout.readline()
            if not line: raise RuntimeError("fixture plugin process exited")
            return json.loads(line)
    try:
        assert rpc({"kind":"init","image":image})["ok"]
        requests=[]
        page=browser.new_page(viewport={"width":1260,"height":900})
        errors=[]
        page.on("pageerror", lambda exc: errors.append(str(exc)))
        def send(payload):
            result=rpc({"kind":"ui","payload":payload})
            requests.append((payload, {"ok":result.get("ok"),"unchanged":result.get("unchanged"),"hasImage":bool(result.get("frame",{}).get("dataUrl"))}))
            return result
        page.expose_function("routeFixtureSlot",send)
        page.add_init_script("""window.harnessMate={theme:'dark',session:{id:'ui-real-session'},onContext(){},onTheme(){},sendToPlugin(payload){return window.routeFixtureSlot(payload);}};""")
        page.goto(ui.HTML)
        ui.wait(page,"document.querySelector('#target option[value=\"window:fixture\"]')")
        assert not any(p["op"]=="observe" for p,r in requests)
        ui.select_and_authorize(page)
        ui.wait(page,"!document.getElementById('image-layer').hidden")
        ui.wait(page,"parseInt(document.getElementById('stat-saved').textContent)>=2")
        assert any(p.get("sinceFrameId") and r["unchanged"] and not r["hasImage"] for p,r in requests)
        assert "暂无有效模型帧" in page.locator("#model-observed").inner_text()
        status=rpc({"kind":"ui","payload":{"op":"status"}})
        assert status["session"]["modelFrameId"] is None and status["metrics"]["previewUnchanged"]>=2
        assert status["session"]["stream"]["pushContextFrames"] is False
        assert status["metrics"]["nativeConditionalHits"]>=2 and status["metrics"]["nativeImageBytesAvoided"]>=2*len(image)
        assert status["metrics"]["atomicActions"]==0
        page.locator(".metric-panel summary").click()
        assert int(page.locator("#stat-native-hits").inner_text().split()[0])>=2
        assert page.locator("#stat-native-bytes").inner_text()!="0 B"
        assert "本地连续采集" in page.locator("#capture-lane").inner_text()
        assert "不主动向模型推视频" in page.locator("#model-lane-detail").inner_text()
        page.locator(".metric-panel summary").click()
        # Invoke the actual public model observe tool in its trusted fixture
        # session: native ImageContent is produced, not merely a UI screenshot.
        result=rpc({"kind":"tool","name":"skydive_observe","input":{}})
        assert any(x.get("type")=="image" for x in result.get("content",[]))
        ui.wait(page,"document.getElementById('model-observed').innerText.includes(':')")
        ui.wait(page,"!document.getElementById('mark-toggle').disabled")
        page.locator("#mark-toggle").click()
        ui.wait(page,"!document.getElementById('guide-toolbar').hidden")
        box=page.locator("#stage").bounding_box()
        scale=min(box["width"]/ui.WIDTH,box["height"]/ui.HEIGHT)
        page.mouse.click(box["x"]+(box["width"]-ui.WIDTH*scale)/2+220*scale,box["y"]+(box["height"]-ui.HEIGHT*scale)/2+180*scale)
        page.locator("#guide-text").fill("实际插件入口圈注验证")
        page.locator("#publish-guide").click()
        ui.wait(page,"document.getElementById('overlay-badge').innerText==='桌面标注中'")
        stats=rpc({"kind":"stats"})
        assert stats["guideCount"]==1 and stats["executeCount"]==0
        page.locator("#top-stop").click()
        ui.wait(page,"document.getElementById('image-layer').hidden")
        status=rpc({"kind":"ui","payload":{"op":"status"}})
        assert not status["active"] and status["session"]["state"]=="stopped"
        assert rpc({"kind":"stats"})["stopCount"]>=1
        assert not errors,errors
        page.close()
        print("PASS: Chromium → real plugin apply/slot → broker → synthetic driver; differential no-image responses, separate real MCP image tool, scoped guide & Stop.")
    finally:
        try: rpc({"kind":"dispose"})
        except (BrokenPipeError,RuntimeError):pass
        proc.stdin.close()
        try:proc.wait(timeout=5)
        except subprocess.TimeoutExpired:proc.terminate();proc.wait(timeout=5)

if __name__=="__main__":
    executable=os.environ.get("CHROMIUM_EXECUTABLE") or shutil.which("chromium") or shutil.which("google-chrome")
    if not executable: raise SystemExit("Chromium executable unavailable")
    with sync_playwright() as p:
        browser=p.chromium.launch(headless=True,executable_path=executable)
        try:run(browser)
        finally:browser.close()
