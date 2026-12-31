"""Window-only X11 driver for a selected window. Standard Python + libX11/libXtst.
Native transport for Linux/Xvfb development tests; no shell or remote display."""
import os,sys,ctypes as c,ctypes.util,json,zlib,struct,base64,re,argparse,signal,hashlib,time,select
P=c.c_void_p; U=c.c_ulong; I=c.c_int
parser=argparse.ArgumentParser()
parser.add_argument('--display'); parser.add_argument('--xauthority')
options=parser.parse_args()
if options.display:
    if not re.fullmatch(r'(?:127\.0\.0\.1)?:\d{1,4}(\.\d+)?',options.display): raise SystemExit('Invalid display')
    os.environ['DISPLAY']=options.display
if options.xauthority: os.environ['XAUTHORITY']=options.xauthority
if not re.fullmatch(r'(?:127\.0\.0\.1)?:\d+(\.\d+)?',os.environ.get('DISPLAY','')): raise SystemExit('Local X11 required')
x=c.CDLL(ctypes.util.find_library('X11') or 'libX11.so.6')
t=c.CDLL(ctypes.util.find_library('Xtst') or 'libXtst.so.6')
def api(lib,name,restype,*args):
    f=getattr(lib,name);f.restype=restype;f.argtypes=list(args);return f
class Attr(c.Structure):
    _fields_=[('x',I),('y',I),('width',I),('height',I),('border_width',I),('depth',I),('visual',P),('root',U),('klass',I),
              ('bit_gravity',I),('win_gravity',I),('backing_store',I),('backing_planes',U),('backing_pixel',U),('save_under',I),
              ('colormap',U),('map_installed',I),('map_state',I),('all_event_masks',c.c_long),('your_event_mask',c.c_long),
              ('do_not_propagate_mask',c.c_long),('override_redirect',I),('screen',P)]
class Img(c.Structure):
    _fields_=[('width',I),('height',I),('xoffset',I),('format',I),('data',P),('byte_order',I),('bitmap_unit',I),
              ('bitmap_bit_order',I),('bitmap_pad',I),('depth',I),('bytes_per_line',I),('bits_per_pixel',I),
              ('red_mask',U),('green_mask',U),('blue_mask',U)]
open_d=api(x,'XOpenDisplay',P,c.c_char_p)
d=open_d(None)
if not d: raise SystemExit('X11 display not available')
root=api(x,'XDefaultRootWindow',U,P)(d)
sync=api(x,'XSync',I,P,I)
bad_event=False
@c.CFUNCTYPE(I,P,P)
def on_error(_d,_event):
    global bad_event
    bad_event=True
    return 0
api(x,'XSetErrorHandler',P,P)(c.cast(on_error,P))
attrs=api(x,'XGetWindowAttributes',I,P,U,c.POINTER(Attr))
query_tree=api(x,'XQueryTree',I,P,U,c.POINTER(U),c.POINTER(U),c.POINTER(c.POINTER(U)),c.POINTER(c.c_uint))
free=api(x,'XFree',I,P)
fetch_name=api(x,'XFetchName',I,P,U,c.POINTER(P))
atom=api(x,'XInternAtom',U,P,c.c_char_p,I)
prop=api(x,'XGetWindowProperty',I,P,U,U,c.c_long,c.c_long,I,U,c.POINTER(U),c.POINTER(I),c.POINTER(U),c.POINTER(U),c.POINTER(P))
translate=api(x,'XTranslateCoordinates',I,P,U,U,I,I,c.POINTER(I),c.POINTER(I),c.POINTER(U))
focus=api(x,'XGetInputFocus',I,P,c.POINTER(U),c.POINTER(I))
query_pointer=api(x,'XQueryPointer',I,P,U,c.POINTER(U),c.POINTER(U),c.POINTER(I),c.POINTER(I),c.POINTER(I),c.POINTER(I),c.POINTER(c.c_uint))
get_image=api(x,'XGetImage',c.POINTER(Img),P,U,I,I,c.c_uint,c.c_uint,U,I)
destroy_image=api(x,'XDestroyImage',I,c.POINTER(Img))
fake_motion=api(t,'XTestFakeMotionEvent',I,P,I,I,I,U)
fake_button=api(t,'XTestFakeButtonEvent',I,P,c.c_uint,I,U)
fake_key=api(t,'XTestFakeKeyEvent',I,P,c.c_uint,I,U)
keysym=api(x,'XStringToKeysym',U,c.c_char_p)
keycode=api(x,'XKeysymToKeycode',c.c_ubyte,P,U)
keyboard_mapping=api(x,'XGetKeyboardMapping',c.POINTER(U),P,c.c_ubyte,I,c.POINTER(I))
query_keys=api(x,'XQueryKeymap',I,P,c.c_char_p)
# Transparent visual guidance: shape-limited, override-redirect window
# with an explicitly empty input shape. No focus acquisition or input.
class XRect(c.Structure):
    _fields_=[('x',c.c_short),('y',c.c_short),('width',c.c_ushort),('height',c.c_ushort)]
class WinSet(c.Structure):
    _fields_=[('background_pixmap',U),('background_pixel',U),('border_pixmap',U),('border_pixel',U),
              ('bit_gravity',I),('win_gravity',I),('backing_store',I),('backing_planes',U),('backing_pixel',U),('save_under',I),
              ('event_mask',c.c_long),('do_not_propagate_mask',c.c_long),('override_redirect',I),('colormap',U),('cursor',U)]
create_window=api(x,'XCreateSimpleWindow',U,P,U,I,I,c.c_uint,c.c_uint,c.c_uint,U,U)
change_window=api(x,'XChangeWindowAttributes',I,P,U,U,c.POINTER(WinSet))
store_name=api(x,'XStoreName',I,P,U,c.c_char_p)
map_raise=api(x,'XMapRaised',I,P,U)
unmap_window=api(x,'XUnmapWindow',I,P,U)
destroy_window=api(x,'XDestroyWindow',I,P,U)
create_gc=api(x,'XCreateGC',P,P,U,U,P)
free_gc=api(x,'XFreeGC',I,P,P)
set_color=api(x,'XSetForeground',I,P,P,U)
fill_rect=api(x,'XFillRectangle',I,P,U,P,I,I,c.c_uint,c.c_uint)
draw_text=api(x,'XDrawString',I,P,U,P,I,I,c.c_char_p,I)
try:
    ext=c.CDLL(ctypes.util.find_library('Xext') or 'libXext.so.6')
    shape_ext=api(ext,'XShapeQueryExtension',I,P,c.POINTER(I),c.POINTER(I))
    shape_version=api(ext,'XShapeQueryVersion',I,P,c.POINTER(I),c.POINTER(I))
    shape_rects=api(ext,'XShapeCombineRectangles',None,P,U,I,I,I,c.POINTER(XRect),I,I,I)
    ev=I();err=I();major=I();minor=I()
    has_shape=bool(shape_ext(d,c.byref(ev),c.byref(err)) and shape_version(d,c.byref(major),c.byref(minor)) and (major.value,minor.value)>=(1,1))
except Exception:has_shape=False
overlay=None
stream=None
selected=None; observation=None; atomic_observation=None
held_buttons=set();held_keys=set()
def attr(w):
    a=Attr()
    return a if attrs(d,w,c.byref(a)) else None
def tree(w):
    rr=U();pp=U();buf=c.POINTER(U)();n=c.c_uint()
    if not query_tree(d,w,c.byref(rr),c.byref(pp),c.byref(buf),c.byref(n)):return (0,[])
    try:return (pp.value,[buf[i] for i in range(n.value)] if buf else [])
    finally:
        if buf: free(buf)
def get_prop(w,name):
    a=atom(d,name.encode(),True)
    if not a:return (0,b'')
    actual=U();fmt=I();n=U();remaining=U();buf=P()
    if prop(d,w,a,0,512,False,0,c.byref(actual),c.byref(fmt),c.byref(n),c.byref(remaining),c.byref(buf))!=0 or not buf:return (0,b'')
    try:
        if fmt.value==32:return (32,list((U*n.value).from_address(buf.value)))
        return (fmt.value,c.string_at(buf,n.value*max(1,fmt.value//8)))
    finally:free(buf)
def name(w):
    fmt,v=get_prop(w,'_NET_WM_NAME')
    if fmt==8 and v:return v.decode('utf-8','replace')[:180]
    p=P()
    if fetch_name(d,w,c.byref(p)) and p:
        try:return c.string_at(p).decode('utf-8','replace')[:180]
        finally:free(p)
    return ''
def box(w,a=None):
    a=a or attr(w)
    if a is None:return None
    xx=I();yy=I();child=U()
    if not translate(d,w,root,0,0,c.byref(xx),c.byref(yy),c.byref(child)):return None
    return dict(x=xx.value,y=yy.value,width=a.width,height=a.height)
def identity(w):
    title=name(w)
    if not title:return None
    fmt,v=get_prop(w,'_NET_WM_PID');pid=int(v[0]) if fmt==32 and v else 0
    _,cls=get_prop(w,'WM_CLASS')
    start=''
    if pid:
        try:
            with open('/proc/%d/stat'%pid,'r',encoding='utf-8') as f: start=f.read().rsplit(')',1)[1].split()[19]
        except OSError: start='unknown'
    fingerprint=zlib.crc32((os.environ.get('DISPLAY','')+ ('|'+title if pid==0 else '')+'|'+str(cls)+'|'+start).encode('utf-8'))
    a=attr(w);bounds=box(w,a)
    if not a or not bounds or a.map_state!=2 or a.width<1 or a.height<1 or a.override_redirect:return None
    return dict(id='x11:%x:%d:%08x'%(w,pid,fingerprint),title=title,pid=pid,bounds=bounds)
def root_child(w):
    if not w or w==root:return 0
    for _ in range(32):
        parent,_=tree(w)
        if parent==root:return w
        if not parent or parent==w:return 0
        w=parent
    return 0
def foreground(w):
    f=U();r=I()
    focus(d,c.byref(f),c.byref(r))
    return root_child(f.value)==w
def intersect(a,b):
    return max(a['x'],b['x'])<min(a['x']+a['width'],b['x']+b['width']) and max(a['y'],b['y'])<min(a['y']+a['height'],b['y']+b['height'])
def pointer():
    rr=U();ch=U();rx=I();ry=I();wx=I();wy=I();mask=c.c_uint()
    if not query_pointer(d,root,c.byref(rr),c.byref(ch),c.byref(rx),c.byref(ry),c.byref(wx),c.byref(wy),c.byref(mask)):raise ValueError('DRIVER_POINTER_UNAVAILABLE')
    return (rx.value,ry.value),ch.value,mask.value
def verify(tid,expected=None,bind=True,allow_own_overlay=False):
    global selected,bad_event
    bad_event=False
    if not isinstance(tid,str) or not re.fullmatch(r'x11:[0-9a-f]+:[0-9]+:[0-9a-f]+',tid):raise ValueError('DRIVER_INVALID_TARGET')
    if selected is not None and selected!=tid:raise ValueError('DRIVER_TARGET_CHANGED')
    w=int(tid.split(':')[1],16)
    actual=identity(w)
    if not actual or actual['id']!=tid or root_child(w)!=w:raise ValueError('DRIVER_TARGET_GONE')
    if not foreground(w):raise ValueError('DRIVER_HUMAN_TAKEOVER_FOCUS')
    b=actual['bounds'];r=attr(root)
    if not r or b['x']<0 or b['y']<0 or b['width']*b['height']>20_000_000 or b['x']+b['width']>r.width or b['y']+b['height']>r.height:raise ValueError('DRIVER_TARGET_NOT_FULLY_VISIBLE')
    _,windows=tree(root)
    if w not in windows:raise ValueError('DRIVER_TARGET_GONE')
    for other in windows[windows.index(w)+1:]:
        if allow_own_overlay and overlay and other==overlay['window']:continue
        a=attr(other)
        if a and a.map_state==2:
            o=box(other,a)
            if o and intersect(b,o):raise ValueError('DRIVER_TARGET_OCCLUDED')
    if expected is not None and b!=expected:raise ValueError('DRIVER_STALE_FRAME')
    sync(d,False)
    if bad_event:raise ValueError('DRIVER_X11_TARGET_ERROR')
    if bind:selected=tid
    return w,b
def read_rgb(image):
    if not image:raise ValueError('DRIVER_CAPTURE_UNAVAILABLE')
    try:
        im=image.contents;w,h=im.width,im.height
        if w<1 or h<1 or w*h>20_000_000 or im.bits_per_pixel not in (16,24,32) or not all((im.red_mask,im.green_mask,im.blue_mask)):raise ValueError('DRIVER_CAPTURE_FORMAT')
        raw=c.string_at(im.data,im.bytes_per_line*h)
        n=im.bits_per_pixel//8;order='little' if im.byte_order==0 else 'big'
        masks=(im.red_mask,im.green_mask,im.blue_mask)
        shifts=[(m&-m).bit_length()-1 for m in masks];maxes=[m>>sh for m,sh in zip(masks,shifts)]
        rgb=bytearray(w*h*3)
        if n==4 and order=='little' and masks==(0xff0000,0xff00,0xff):
            for y in range(h):
                src=raw[y*im.bytes_per_line:y*im.bytes_per_line+w*4]
                offset=y*w*3
                rgb[offset:offset+w*3:3]=src[2::4];rgb[offset+1:offset+w*3:3]=src[1::4];rgb[offset+2:offset+w*3:3]=src[0::4]
        else:
            for y in range(h):
                for z in range(w):
                    off=y*im.bytes_per_line+z*n;p=int.from_bytes(raw[off:off+n],order)
                    off=(y*w+z)*3
                    rgb[off:off+3]=bytes((((p&m)>>sh)*255//mx for m,sh,mx in zip(masks,shifts,maxes)))
        return bytes(rgb),w,h
    finally:destroy_image(image)
def png_from_rgb(rgb,w,h):
    def chunk(k,v):return struct.pack('!I',len(v))+k+v+struct.pack('!I',zlib.crc32(k+v)&0xffffffff)
    rows=(b'\x00'+rgb[y*w*3:(y+1)*w*3] for y in range(h))
    return b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR',struct.pack('!2I5B',w,h,8,2,0,0,0))+chunk(b'IDAT',zlib.compress(b''.join(rows),3))+chunk(b'IEND',b'')
def tile_metadata(frame,include):
    w,h=frame['width'],frame['height'];columns=(w+31)//32;rows=(h+31)//32
    data=dict(algorithm='sha256-rgb-tiles-v1',tileSize=32,columns=columns,rows=rows,frameHash=frame['frameHash'])
    if include:
        if 'hashes' not in frame:
            rgb=frame['rgb'];hashes=[]
            for y in range(0,h,32):
                th=min(32,h-y)
                for z in range(0,w,32):
                    tw=min(32,w-z)*3
                    digest=hashlib.sha256()
                    for row in range(y,y+th):
                        offset=(row*w+z)*3;digest.update(rgb[offset:offset+tw])
                    hashes.append(digest.hexdigest())
            frame['hashes']=hashes
        data['hashes']=frame['hashes']
    return data
def clear_overlay():
    global overlay
    if overlay:
        own=overlay;overlay=None
        try:destroy_window(d,own['window']);sync(d,False)
        finally:pass
def overlay_hide():
    if overlay:
        unmap_window(d,overlay['window']);sync(d,False)
        a=attr(overlay['window'])
        if a and a.map_state==2:
            clear_overlay();raise ValueError('DRIVER_OVERLAY_HIDE_UNCONFIRMED')
def overlay_check():
    if not overlay:return
    if time.monotonic()>=overlay['deadline']:clear_overlay();return
    try:verify(overlay['id'],overlay['bounds'],bind=False,allow_own_overlay=True)
    except Exception:clear_overlay()
def overlay_draw():
    if not overlay:return
    o=overlay;w=o['window']
    gc=create_gc(d,w,0,None)
    if not gc:raise ValueError('DRIVER_OVERLAY_DRAW_FAILED')
    try:
        for box,color in o['boxes']:
            set_color(d,gc,color);fill_rect(d,w,gc,box[0],box[1],box[2],box[3])
        if o['label']:
            tx,ty,text=o['label'];set_color(d,gc,0xffffff);draw_text(d,w,gc,tx,ty,text,len(text))
    finally:free_gc(d,gc)
    sync(d,False)
def overlay_restore():
    overlay_check()
    if overlay:
        map_raise(d,overlay['window']);sync(d,False);overlay_draw()
        if not foreground(int(overlay['id'].split(':')[1],16)):
            clear_overlay();raise ValueError('DRIVER_OVERLAY_FOCUS_CHANGED')
def show_overlay(tid,bounds,a):
    global overlay
    if not has_shape:raise ValueError('DRIVER_OVERLAY_SHAPE_UNAVAILABLE')
    clear_overlay();w,b=verify(tid,bounds)
    if not isinstance(a,dict) or a.get('kind') not in ('point','rect','text'):raise ValueError('DRIVER_INVALID_GUIDE')
    kind=a['kind'];px=a.get('x');py=a.get('y');ttl=a.get('ttlMs',10000)
    bw,bh=b['width'],b['height']
    if bw>32767 or bh>32767 or type(px)!=int or type(py)!=int or not(0<=px<bw and 0<=py<bh) or type(ttl)!=int or not(500<=ttl<=15000):raise ValueError('DRIVER_INVALID_GUIDE')
    text=a.get('text','')
    if not isinstance(text,str) or len(text)>160 or any(ord(ch)<32 or ord(ch)==127 for ch in text):raise ValueError('DRIVER_INVALID_GUIDE')
    boxes=[]
    def rect(x0,y0,ww,hh,color):
        x1=min(bw,x0+ww);y1=min(bh,y0+hh);x0=max(0,x0);y0=max(0,y0)
        if x1>x0 and y1>y0:boxes.append(((x0,y0,x1-x0,y1-y0),color))
    green=0x24efd3;dark=0x10354d
    if kind=='point':
        # Four corners/cross hair leave the underlying target visible.
        rect(px-10,py-2,21,4,green);rect(px-2,py-10,4,21,green)
    elif kind=='rect':
        rw=a.get('width');rh=a.get('height')
        if type(rw)!=int or type(rh)!=int or rw<1 or rh<1 or px+rw>bw or py+rh>bh:raise ValueError('DRIVER_INVALID_GUIDE')
        rect(px,py,rw,min(3,rh),green);rect(px,py+max(0,rh-3),rw,min(3,rh),green)
        rect(px,py,min(3,rw),rh,green);rect(px+max(0,rw-3),py,min(3,rw),rh,green)
    # Core X11 font is ASCII on the Xvfb fixture; always visibly label AI,
    # replace unrepresentable glyphs rather than failing or showing raw bytes.
    label=('AI GUIDE'+(': '+text if text else '')).encode('ascii','replace')
    label=label[:max(1,(bw-12)//7)]
    tw=min(bw,max(42,len(label)*7+12));th=min(bh,24)
    lx=max(0,min(px+10,bw-tw));ly=max(0,min(py+12,bh-th))
    if kind=='text':lx=max(0,min(px,bw-tw));ly=max(0,min(py,bh-th))
    rect(lx,ly,tw,th,dark);rect(lx,ly,tw,2,green)
    own=create_window(d,root,b['x'],b['y'],bw,bh,0,0,dark)
    if not own:raise ValueError('DRIVER_OVERLAY_UNAVAILABLE')
    try:
        flag=WinSet();flag.override_redirect=True;change_window(d,own,1<<9,c.byref(flag))
        store_name(d,own,b'Skydive AI Guide (click-through)')
        shape=(XRect*len(boxes))(*(XRect(*r) for r,_ in boxes))
        shape_rects(d,own,0,0,0,shape,len(boxes),0,0) # ShapeBounding
        shape_rects(d,own,2,0,0,None,0,0,0) # ShapeInput: empty
        sync(d,False)
        if bad_event:raise ValueError('DRIVER_OVERLAY_SHAPE_FAILED')
        overlay=dict(window=own,id=tid,bounds=b,deadline=time.monotonic()+ttl/1000,boxes=boxes,label=(lx+6,ly+min(17,th-1),label))
        overlay_restore()
        if not overlay:raise ValueError('DRIVER_OVERLAY_TARGET_DRIFT')
        return dict(ok=True,visible=True,platform='linux-x11-shape')
    except Exception:
        if overlay:clear_overlay()
        else:destroy_window(d,own);sync(d,False)
        raise
def acquire_frame(tid,expected_pointer=None,expected_bounds=None):
    start=time.monotonic()
    if overlay:overlay_hide()
    succeeded=False
    try:
        w,b=verify(tid)
        if expected_bounds is not None and b!=expected_bounds:raise ValueError('DRIVER_STREAM_TARGET_GEOMETRY_CHANGED')
        at,_,_=pointer()
        if expected_pointer is not None:idle((expected_pointer['x'],expected_pointer['y']))
        rgb,ww,hh=read_rgb(get_image(d,w,0,0,b['width'],b['height'],U(-1).value,2))
        if ww!=b['width'] or hh!=b['height']:raise ValueError('DRIVER_CAPTURE_GEOMETRY')
        verify(tid,b)
        if pointer()[0]!=at:raise ValueError('DRIVER_HUMAN_TAKEOVER_INPUT')
        raw_hash=hashlib.sha256(rgb).hexdigest()
        result=dict(targetId=tid,bounds=b,width=ww,height=hh,rgb=rgb,frameHash=raw_hash,pointer=dict(x=at[0],y=at[1]),foreground=True,source='x11-window',capturedAt=int(time.time()*1000),captureMs=round((time.monotonic()-start)*1000,2))
        succeeded=True;return result
    finally:
        if succeeded:overlay_restore()
        else:clear_overlay()
def stream_info():
    if not stream:return dict(active=False)
    f=stream.get('frame')
    return dict(active=stream['active'],sequence=stream['sequence'],captured=stream['captured'],dropped=stream['dropped'],changed=stream['changed'],targetFps=stream['fps'],pushContextFrames=stream['pushContextFrames'],error=stream.get('error'),captureMs=f['captureMs'] if f else None,capturedAt=f['capturedAt'] if f else None,ageMs=max(0,int(time.time()*1000)-f['capturedAt']) if f else None)
def put_frame(frame):
    if not stream or not stream['active']:return
    previous=stream.get('frame')
    if previous:
        if stream['consumed']!=stream['sequence']:stream['dropped']+=1
        if previous['frameHash']==frame['frameHash'] and previous['width']==frame['width'] and previous['height']==frame['height']:
            for k in ('dataUrl','hashes','encodeMs'):
                if k in previous:frame[k]=previous[k]
        else:stream['changed']+=1
    else:stream['changed']+=1
    stream['captured']+=1;stream['sequence']+=1
    frame['sequence']=stream['sequence'];stream['frame']=frame
def notify_stream_stop():
    global observation,atomic_observation
    observation=None;atomic_observation=None
    if stream and not stream.get('stopSent'):
        stream['stopSent']=True
        print(json.dumps(dict(event='streamState',streamId=stream['id'],stream=stream_info())),flush=True)
def maybe_push():
    if not stream or not stream['active'] or not stream['pushContextFrames'] or not stream.get('frame') or time.monotonic()<stream['nextPush']:return
    stream['nextPush']=time.monotonic()+1.0
    frame=stream['frame']
    # Stream push is context-only: no new action observation and no replay.
    try:
        result=frame_result(frame,False,'push')
        print(json.dumps(dict(event='streamFrame',streamId=stream['id'],frame=result),ensure_ascii=False),flush=True)
    except Exception as e:
        stream['active']=False;stream['frame']=None;stream['error']=str(e)[:300];clear_overlay();notify_stream_stop()
def tick_stream():
    if not stream or not stream['active'] or time.monotonic()<stream['next']:return
    # No request queue or video backlog: skip missed deadlines instead of a catchup burst.
    due=time.monotonic()
    try:put_frame(acquire_frame(stream['target'],expected_bounds=stream['bounds']));maybe_push()
    except Exception as e:
        stream['active']=False;stream['frame']=None;stream['error']=str(e)[:300];clear_overlay();notify_stream_stop()
    finally:stream['next']=max(due+1/stream['fps'],time.monotonic())
def frame_result(frame,include,delivery,known_hash=None):
    start=time.monotonic();reused='dataUrl' in frame
    unchanged=known_hash is not None and frame['frameHash']==known_hash
    if not unchanged and not reused:
        raw=png_from_rgb(frame['rgb'],frame['width'],frame['height'])
        if len(raw)>2*1024*1024:raise ValueError('DRIVER_IMAGE_TOO_LARGE')
        frame['dataUrl']='data:image/png;base64,'+base64.b64encode(raw).decode()
        frame['encodeMs']=round((time.monotonic()-start)*1000,2)
    result=dict(targetId=frame['targetId'],bounds=frame['bounds'],width=frame['width'],height=frame['height'],foreground=True,elements=[],source=frame['source'],pointer=frame['pointer'],tiles=tile_metadata(frame,include and not unchanged),stream={**stream_info(),'captureMs':frame['captureMs'],'capturedAt':frame['capturedAt'],'ageMs':max(0,int(time.time()*1000)-frame['capturedAt']),'encodeMs':0 if unchanged else frame['encodeMs'],'encodeReused':reused and not unchanged,'delivery':delivery,'sequence':frame.get('sequence',0)})
    if unchanged:
        result['unchanged']=True;result['stream']['encodingSkipped']=True
    else:result['dataUrl']=frame['dataUrl']
    return result
def required_hash(v):
    if not isinstance(v,str) or not re.fullmatch(r'[0-9a-f]{64}',v):raise ValueError('DRIVER_INVALID_FRAME_HASH')
    return v
def button(n,pressed):
    if not fake_button(d,n,pressed,0):raise ValueError('DRIVER_INPUT_FAILED')
    if pressed:held_buttons.add(n)
    else:held_buttons.discard(n)
def press(k,pressed):
    if not fake_key(d,k,pressed,0):raise ValueError('DRIVER_INPUT_FAILED')
    if pressed:held_keys.add(k)
    else:held_keys.discard(k)
def release_self():
    # Release only synthesized presses still owned by this helper, never
    # arbitrary user-held keys; SIGKILL cannot provide this guarantee.
    for n in list(held_buttons):
        try:button(n,False)
        except Exception:pass
    for k in list(held_keys):
        try:press(k,False)
        except Exception:pass
    sync(d,False)
def terminate(_signal,_frame):
    clear_overlay();release_self();raise SystemExit(0)
signal.signal(signal.SIGTERM,terminate)
signal.signal(signal.SIGINT,terminate)
def plan_key(symbol):
    sym=keysym(symbol.encode())
    k=keycode(d,sym)
    if not k:raise ValueError('DRIVER_UNSUPPORTED_X11_KEY')
    count=I();data=keyboard_mapping(d,k,1,c.byref(count))
    if not data:raise ValueError('DRIVER_UNSUPPORTED_X11_KEY')
    try:
        if data[0]==sym:return k,False
        if count.value>1 and data[1]==sym:return k,True
    finally:free(data)
    raise ValueError('DRIVER_UNSUPPORTED_X11_KEY')
def idle(at):
    pos,_,mask=pointer()
    if pos!=at or mask&0x1f00:raise ValueError('DRIVER_HUMAN_TAKEOVER_INPUT')
    buf=c.create_string_buffer(32);query_keys(d,buf)
    if any(buf.raw):raise ValueError('DRIVER_HUMAN_TAKEOVER_INPUT')
def act(tid,b,a):
    global observation,atomic_observation
    atomic_observation=None
    clear_overlay()
    w,now=verify(tid,b)
    if observation is None or observation[0]!=tid or observation[1]!=b:raise ValueError('DRIVER_OBSERVE_FIRST')
    at=observation[2];observation=None;idle(at)
    kind=a.get('kind')
    def point(xv,yv):
        if type(xv)!=int or type(yv)!=int or not (0<=xv<b['width'] and 0<=yv<b['height']):raise ValueError('DRIVER_COORDINATES_OUT_OF_BOUNDS')
        return b['x']+xv,b['y']+yv
    def move(p):
        if not fake_motion(d,-1,p[0],p[1],0):raise ValueError('DRIVER_INPUT_FAILED')
    if kind in ('click','doubleClick','move','scroll','drag'):
        p=point(a.get('x'),a.get('y'))
        if kind=='drag':end=point(a.get('toX'),a.get('toY'))
        if kind in ('click','doubleClick','drag'):btn={'left':1,'middle':2,'right':3}.get(a.get('button','left'))
        if kind in ('click','doubleClick','drag') and not btn:raise ValueError('DRIVER_INVALID_BUTTON')
        if kind=='scroll':
            dx=a.get('dx');dy=a.get('dy')
            if type(dx)!=int or type(dy)!=int or (not dx and not dy) or max(abs(dx),abs(dy))>30:raise ValueError('DRIVER_INVALID_SCROLL')
        verify(tid,b);idle(at);move(p);sync(d,False)
        if pointer()[0]!=p or pointer()[1]!=w or not foreground(w):raise ValueError('DRIVER_UNCERTAIN_TARGET')
        if kind in ('click','doubleClick'):
            for _ in range(2 if kind=='doubleClick' else 1):button(btn,True);button(btn,False)
        elif kind=='scroll':
            for value,positive,negative in ((dx,7,6),(dy,5,4)):
                for _ in range(abs(value)):button(positive if value>0 else negative,True);button(positive if value>0 else negative,False)
        elif kind=='drag':
            button(btn,True)
            try:
                for step in range(1,9):move((p[0]+(end[0]-p[0])*step//8,p[1]+(end[1]-p[1])*step//8))
            finally:button(btn,False)
    elif kind in ('type','key'):
        shift=keycode(d,keysym(b'Shift_L'));ctrl=keycode(d,keysym(b'Control_L'))
        if kind=='type':
            v=a.get('text')
            if isinstance(v,str):v=v.replace('\r\n','\n')
            if not isinstance(v,str) or not 0<len(v)<=2000 or any(not (32<=ord(ch)<=126 or ch in '\n\t\r') for ch in v):raise ValueError('DRIVER_X11_ASCII_ONLY')
            seq=[plan_key('space' if ch==' ' else 'Return' if ch in '\n\r' else 'Tab' if ch=='\t' else ch if ch.isalnum() else {
               '!':'exclam','"':'quotedbl','#':'numbersign','$':'dollar','%':'percent','&':'ampersand',"'":'apostrophe','(':'parenleft',')':'parenright','*':'asterisk','+':'plus',',':'comma','-':'minus','.':'period','/':'slash',':':'colon',';':'semicolon','<':'less','=':'equal','>':'greater','?':'question','@':'at','[':'bracketleft','\\':'backslash',']':'bracketright','^':'asciicircum','_':'underscore','`':'grave','{':'braceleft','|':'bar','}':'braceright','~':'asciitilde'}[ch]) for ch in v]
            mod=False
        else:
            k=a.get('key')
            allowed={'Enter':'Return','Tab':'Tab','Escape':'Escape','Backspace':'BackSpace','Delete':'Delete','Left':'Left','Right':'Right','Up':'Up','Down':'Down','Home':'Home','End':'End','PageUp':'Page_Up','PageDown':'Page_Down','Space':'space'}
            if isinstance(k,str) and k in ('Ctrl+A','Ctrl+L','Ctrl+F','Ctrl+Z','Ctrl+Y','Ctrl+S'):seq=[plan_key(k[-1].lower())];mod=True
            elif k=='Shift+Tab':seq=[(plan_key('Tab')[0],True)];mod=False
            elif k in allowed:seq=[plan_key(allowed[k])];mod=False
            else:raise ValueError('DRIVER_INVALID_KEY')
        verify(tid,b);idle(at)
        if mod:press(ctrl,True)
        try:
            for k,s in seq:
                if not foreground(w):raise ValueError('DRIVER_UNCERTAIN_TARGET')
                if s:press(shift,True)
                try:press(k,True);press(k,False)
                finally:
                    if s:press(shift,False)
        finally:
            if mod:press(ctrl,False)
    else:raise ValueError('DRIVER_INVALID_ACTION')
    sync(d,False)
    if bad_event:raise ValueError('DRIVER_UNCERTAIN_RESULT')
    return dict(ok=True,targetId=tid,method='x11-xtest',effect='delivered_unverified',foreground=foreground(w))
def conditional_execute(tid,msg):
    global observation,atomic_observation
    start=time.monotonic();prior_atomic=atomic_observation;observation=None;atomic_observation=None
    elapsed=lambda:round((time.monotonic()-start)*1000,2)
    try:
        expected=required_hash(msg.get('expectedFrameHash'))
        p=msg.get('expectedPointer');bounds=msg.get('bounds')
        if not isinstance(p,dict) or set(p)!= {'x','y'} or any(type(p[k])!=int for k in ('x','y')):raise ValueError('DRIVER_INVALID_POINTER_STATE')
        if not isinstance(bounds,dict) or set(bounds)!= {'x','y','width','height'} or any(type(bounds[k])!=int for k in bounds):raise ValueError('DRIVER_INVALID_BOUNDS')
        if not prior_atomic:raise ValueError('DRIVER_OBSERVE_FIRST')
        if prior_atomic!=(tid,bounds,(p['x'],p['y'])):raise ValueError('DRIVER_STALE_OR_USER_INPUT')
        if stream and stream['active'] and (stream['target']!=tid or stream['bounds']!=bounds):raise ValueError('DRIVER_STREAM_TARGET_GEOMETRY_CHANGED')
        clear_overlay()
        # Always reacquire actual pixels; never dispatch based on a cached
        # hash/image. Existing native focus, idle and geometry guards remain.
        f=acquire_frame(tid,p,bounds)
        preflight=elapsed()
        if f['frameHash']!=expected:
            if stream and stream['active']:put_frame(f);stream['consumed']=stream['sequence']
            raw=frame_result(f,True,'fresh')
            atomic_observation=(tid,f['bounds'],(f['pointer']['x'],f['pointer']['y']))
            return dict(ok=False,notStarted=True,stale=True,frame=raw,preflightMs=preflight)
        observation=(tid,f['bounds'],(f['pointer']['x'],f['pointer']['y']))
    except Exception as e:
        observation=None;atomic_observation=None
        error=str(e)
        return dict(ok=False,notStarted=True,error=error[:300] if error.startswith('DRIVER_') else 'DRIVER_NATIVE_ERROR',preflightMs=elapsed())
    # No encode, no second IPC, no intervening native capture. Any failure
    # from this point can follow partial input; propagate UNKNOWN, never stale.
    if stream:stream['frame']=None;stream['next']=0
    act_start=time.monotonic()
    result=act(tid,bounds,msg.get('action') or {})
    return {**result,'preflightMs':preflight,'actionMs':round((time.monotonic()-act_start)*1000,2),'verifiedAt':f['capturedAt']}
def run(msg):
    global observation,atomic_observation,stream
    op=msg.get('op')
    if op=='list':
        _,ws=tree(root);out=[]
        for w in reversed(ws):
            if overlay and w==overlay['window']:continue
            try:
                a=identity(w)
                if a:out.append(dict(**a,foreground=foreground(w)))
            except Exception:pass
        return out[:200]
    tid=msg.get('targetId')
    if op in ('capture','execute','guide','conditionalExecute') and stream and not stream['active'] and stream.get('error'):
        raise ValueError(stream['error'])
    if op=='clearGuide':
        if selected is not None and selected!=tid:raise ValueError('DRIVER_TARGET_CHANGED')
        clear_overlay();return dict(ok=True,visible=False)
    if op=='guide':return show_overlay(tid,msg.get('bounds'),msg.get('annotation') or {})
    if op=='streamStart':
        fps=msg.get('fps',8);push_context=msg.get('pushContextFrames',True)
        if type(push_context)!=bool:raise ValueError('DRIVER_INVALID_STREAM_PUSH_MODE')
        if type(fps)!=int or not 1<=fps<=12:raise ValueError('DRIVER_INVALID_STREAM_FPS')
        if stream and stream['active'] and stream['target']!=tid:raise ValueError('DRIVER_TARGET_CHANGED')
        _,locked=verify(tid,allow_own_overlay=True)
        sid=msg.get('streamId')
        if not isinstance(sid,str) or not re.fullmatch(r'[a-f0-9-]{36}',sid):raise ValueError('DRIVER_INVALID_STREAM_ID')
        observation=None;atomic_observation=None
        stream=dict(active=True,target=tid,bounds=locked,id=sid,fps=fps,pushContextFrames=push_context,next=0,nextPush=0,sequence=0,captured=0,dropped=0,changed=0,consumed=0,frame=None)
        tick_stream()
        if not stream['active']:raise ValueError(stream['error'])
        return dict(ok=True,stream=stream_info())
    if op=='streamStop':
        if selected is not None and selected!=tid:raise ValueError('DRIVER_TARGET_CHANGED')
        if stream:stream['active']=False;stream['frame']=None;notify_stream_stop()
        observation=None;atomic_observation=None;clear_overlay();return dict(ok=True,stream=stream_info())
    if op=='streamStatus':
        return dict(ok=True,stream=stream_info())
    if op=='conditionalExecute':return conditional_execute(tid,msg)
    if op=='capture':
        prior_atomic=atomic_observation;observation=None;atomic_observation=None
        known=required_hash(msg['knownFrameHash']) if 'knownFrameHash' in msg else None
        prefer=msg.get('preferStream',False) is True
        if prefer:
            if not stream or not stream['active'] or stream['target']!=tid:
                raise ValueError((stream or {}).get('error') or 'DRIVER_STREAM_NOT_READY')
            frame=stream.get('frame')
            if not frame or int(time.time()*1000)-frame['capturedAt']>500:raise ValueError('DRIVER_STREAM_STALE')
            verify(tid,frame['bounds'],allow_own_overlay=True)
            if 'expectedPointer' in msg:
                expected=msg['expectedPointer']
                idle((expected['x'],expected['y']))
                if frame['pointer']!=expected:raise ValueError('DRIVER_HUMAN_TAKEOVER_INPUT')
            stream['consumed']=stream['sequence']
        else:
            frame=acquire_frame(tid,msg.get('expectedPointer'),stream['bounds'] if stream and stream['active'] and stream['target']==tid else None)
            if stream and stream['active'] and stream['target']==tid:
                put_frame(frame);stream['consumed']=stream['sequence']
                if 'expectedPointer' in msg:stream['next']=max(stream['next'],time.monotonic()+0.15)
        result=frame_result(frame,msg.get('includeTiles',False) is True,'cached' if prefer else 'fresh',known)
        b=frame['bounds'];at=frame['pointer'];new_observation=(tid,b,(at['x'],at['y']))
        if not (prefer and result.get('unchanged')):observation=new_observation
        atomic_observation=new_observation if msg.get('markModel') is True else prior_atomic
        return result
    if op=='execute':
        if stream:stream['frame']=None;stream['next']=0
        return act(tid,msg.get('bounds'),msg.get('action') or {})
    raise ValueError('DRIVER_INVALID_REQUEST')
# Single native dispatcher: background capture at bounded cadence, latest-only
# slot, and strictly serialized native actions. No raw frame is pushed without
# a parent request. The loop is woken immediately by stdin.
buffer=b''
try:
    while True:
        overlay_check()
        ready,_,_=select.select([sys.stdin.fileno()],[],[],0)
        if not ready:
            tick_stream()
            timeout=0.08
            if stream and stream['active']:timeout=min(timeout,max(0,stream['next']-time.monotonic()))
            ready,_,_=select.select([sys.stdin.fileno()],[],[],timeout)
        if not ready:continue
        chunk=os.read(sys.stdin.fileno(),65536)
        if not chunk:break
        buffer+=chunk
        if len(buffer)>65536 and b'\n' not in buffer:raise ValueError('DRIVER_REQUEST_TOO_LARGE')
        while b'\n' in buffer:
            raw,buffer=buffer.split(b'\n',1);msg={}
            try:
                if len(raw)>65536:raise ValueError('DRIVER_REQUEST_TOO_LARGE')
                msg=json.loads(raw.decode('utf-8'))
                print(json.dumps(dict(id=msg['id'],result=run(msg)),ensure_ascii=False),flush=True)
            except Exception as e:
                release_self()
                print(json.dumps(dict(id=msg.get('id'),error=str(e)[:300])),flush=True)
        tick_stream()
finally:
    clear_overlay();release_self();api(x,'XCloseDisplay',I,P)(d)
