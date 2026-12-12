import type { InstalledPluginInfo } from '@harnessmate/protocol';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  acceptPreviewFrame, previewSizeForWidth, NativeBrowserPanel, parseManualPreviewCheck, parsePreviewUrl, previewKeyboardInput,
  releaseNativePreview, resolveNativePreviewOwner, scalePreviewPoint, selectNativePreviewOwner,
} from '../src/plugins/v10-html-native/NativeBrowserPanel';
import type { DeskApi } from '../src/plugins/v10-html-native/desk-types';

const instanceId='v10-active';
const owner={
  id:'hm.plugin.v10-html-native',instanceId,runId:'current-run',sourceKind:'bundled',
  enabled:true,runtimeState:'ACTIVE',permissions:['storage:plugin','browser:preview'],
  providedContracts:[{contract:'application.view.v1'}],
} as InstalledPluginInfo;
const url='http://127.0.0.1:18088/';
const frame={width:720,height:405,dataUrl:'data:image/jpeg;base64,/9j/AA=='};

describe('V10 native browser surface',()=>{
  it('only accepts explicit credential-free HTTP(S) addresses and retains a requested port',()=>{
    expect(parsePreviewUrl(' '+url+' ')).toBe(url);
    expect(parsePreviewUrl('https://example.test')).toBe('https://example.test/');
    for(const unsafe of ['file:///C:/private','javascript:1','data:image/jpeg;base64,AAA=', 'https://hidden:pass@example.test/', 'not a URL']){
      expect(()=>parsePreviewUrl(unsafe)).toThrow(/HTTP/);
    }
  });
  it('cannot borrow a different or disabled ownership run, even if that peer has permission',()=>{
    expect(selectNativePreviewOwner(instanceId,[owner])).toEqual({pluginId:owner.id,instanceId,runId:owner.runId});
    expect(selectNativePreviewOwner(instanceId,[{...owner,id:'hm.plugin.browser-desktop'}])).toBeNull();
    expect(selectNativePreviewOwner(instanceId,[{...owner,sourceKind:'dev'}])).toBeNull();
    expect(selectNativePreviewOwner(instanceId,[{...owner,runId:''}])).toBeNull();
    expect(selectNativePreviewOwner(instanceId,[{...owner,enabled:false}])).toBeNull();
    expect(selectNativePreviewOwner(instanceId,[{...owner,runtimeState:'PENDING'}])).toBeNull();
    expect(selectNativePreviewOwner(instanceId,[{...owner,permissions:['storage:plugin']}])).toBeNull();
    expect(selectNativePreviewOwner('different-default',[owner])).toBeNull();
  });
  it('reads only current bound identity via the public local catalog, with cancellation',async()=>{
    const get=vi.fn(async(path:string)=>path.endsWith('composition')?{bindings:{'application.view.v1':instanceId}}:{plugins:[owner]});
    const api={get} as unknown as DeskApi;
    const controller=new AbortController();
    expect(await resolveNativePreviewOwner(api,controller.signal)).toMatchObject({instanceId,runId:owner.runId});
    expect(get.mock.calls.map(([path])=>path)).toEqual(['/api/v1/plugins/composition','/api/v1/plugins']);
    controller.abort();
    await expect(resolveNativePreviewOwner(api,controller.signal)).rejects.toMatchObject({name:'AbortError'});
  });
  it('paints only native JPEG data and maps points onto bounded real guest coordinates',()=>{
    const bounds={left:20,top:30,width:360,height:202.5};
    expect(acceptPreviewFrame(frame)).toBe(true);
    expect(acceptPreviewFrame({...frame,dataUrl:'data:image/svg+xml,<svg/>'})).toBe(false);
    expect(acceptPreviewFrame({...frame,dataUrl:'https://example.test/image.jpg'})).toBe(false);
    expect(acceptPreviewFrame({...frame,dataUrl:'data:image/jpeg;base64,AA=='})).toBe(false);
    expect(acceptPreviewFrame({...frame,width:NaN})).toBe(false);
    expect(acceptPreviewFrame({...frame,height:2000})).toBe(false);
    expect(scalePreviewPoint(bounds,frame,200,131.25)).toEqual({x:360,y:202});
    expect(scalePreviewPoint(bounds,frame,379.99,232.49)).toEqual({x:719,y:404});
    expect(scalePreviewPoint(bounds,frame,380,30)).toBeNull();
    expect(scalePreviewPoint(bounds,frame,NaN,30)).toBeNull();
  });
  it('fits the guest to the host width while staying within native size bounds',()=>{
    expect(previewSizeForWidth(619)).toEqual({width:619,height:348});
    expect(previewSizeForWidth(432.2)).toEqual({width:432,height:243});
    expect(previewSizeForWidth(190)).toEqual({width:240,height:180});
    expect(previewSizeForWidth(1970)).toEqual({width:1600,height:900});
    expect(previewSizeForWidth(0)).toBeNull();
    expect(previewSizeForWidth(Infinity)).toBeNull();
  });
  it('forwards supported keys and printable text without capturing host shortcuts, Tab or IME',()=>{
    expect(previewKeyboardInput({key:'ArrowLeft'})).toEqual({type:'key',key:'Left'});
    expect(previewKeyboardInput({key:'中'})).toEqual({type:'text',text:'中'});
    expect(previewKeyboardInput({key:'Tab'})).toBeNull();
    expect(previewKeyboardInput({key:'k',ctrlKey:true})).toBeNull();
    expect(previewKeyboardInput({key:'Enter',isComposing:true})).toBeNull();
  });
  it('reads one local manual check with a safe origin and never keeps full URLs',()=>{
    const valid=JSON.stringify({at:1760000000000,origin:'http://127.0.0.1:18088'});
    expect(parseManualPreviewCheck(valid)).toEqual({at:1760000000000,origin:'http://127.0.0.1:18088'});
    for(const origin of ['https://qa.test/path','https://qa.test?hint','https://qa.test#label',
      'https://user@example.test','file:///private','null','']){
      expect(parseManualPreviewCheck(JSON.stringify({at:1760000000000,origin}))).toBeNull();
    }
    expect(parseManualPreviewCheck(JSON.stringify({at:-1,origin:'https://qa.test'}))).toBeNull();
    expect(parseManualPreviewCheck(JSON.stringify({at:9007199254740991,origin:'https://qa.test'}))).toBeNull();
    expect(parseManualPreviewCheck(null)).toBeNull();
    expect(parseManualPreviewCheck('{')).toBeNull();
  });
  it('unsubscribes before destroying a guest, and has no phantom frame or available browser without preload',()=>{
    const sequence:string[]=[];
    releaseNativePreview({id:'fixture',unsubscribe:()=>{sequence.push('unsubscribe');},bridge:{
      call:async(_id,method)=>{sequence.push(method);},subscribe:()=>()=>{},
    }});
    expect(sequence).toEqual(['unsubscribe','destroy']);
    const markup=renderToStaticMarkup(<NativeBrowserPanel app={{api:{} as DeskApi,connected:true}}/>);
    expect(markup).toContain('data-testid="v10-native-browser"');
    expect(markup).toContain('aria-label="预览网址"');
    expect(markup).toContain('role="tablist"');
    expect(markup).toContain('role="tabpanel"');
    expect(markup).toContain('aria-selected="true"');
    expect(markup).toContain('普通网页不能开启本地预览');
    expect(markup).not.toContain('v10-native-browser-frame');
    expect(markup).toMatch(/disabled=""[^>]*>.*?记作人工已检查/);
    expect(markup).toMatch(/disabled=""[^>]*>打开预览/);
    expect(markup).not.toContain('iframe');
  });
});
