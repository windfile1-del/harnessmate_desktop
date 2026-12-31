"""Test-only real X server probe for a tightly isolated fixture target."""
import ctypes as c, ctypes.util, json,sys,os
assert os.environ.get('DISPLAY','').startswith(('127.0.0.1:',':'))
P=c.c_void_p; U=c.c_ulong; I=c.c_int
x=c.CDLL(ctypes.util.find_library('X11'));t=c.CDLL(ctypes.util.find_library('Xtst'))
def api(lib,name,ret,*args):
 f=getattr(lib,name);f.restype=ret;f.argtypes=list(args);return f
d=api(x,'XOpenDisplay',P,c.c_char_p)(None);assert d
root=api(x,'XDefaultRootWindow',U,P)(d)
px,py=int(sys.argv[1]),int(sys.argv[2])
sync=api(x,'XSync',I,P,I)
get=api(x,'XGetImage',P,P,U,I,I,c.c_uint,c.c_uint,U,I)
pixel=api(x,'XGetPixel',U,P,I,I)
destroy=api(x,'XDestroyImage',I,P)
im=get(d,root,px,py,1,1,U(-1).value,2);assert im
v=pixel(im,0,0);destroy(im)
# Optional test action uses the isolated fixture's already verified target ID.
clicked=False;hit=0
if len(sys.argv)>3:
 target=int(sys.argv[3],16)
 api(t,'XTestFakeMotionEvent',I,P,I,I,I,U)(d,-1,px,py,0);sync(d,False)
 rr=U();ch=U();rx=I();ry=I();wx=I();wy=I();mask=c.c_uint()
 api(x,'XQueryPointer',I,P,U,c.POINTER(U),c.POINTER(U),c.POINTER(I),c.POINTER(I),c.POINTER(I),c.POINTER(I),c.POINTER(c.c_uint))(d,root,c.byref(rr),c.byref(ch),c.byref(rx),c.byref(ry),c.byref(wx),c.byref(wy),c.byref(mask))
 hit=ch.value
 # Only inject if the real hit passes through to the expected fixture.
 if hit==target and not (len(sys.argv)>4 and sys.argv[4]=="move"):
  cb=api(t,'XTestFakeButtonEvent',I,P,c.c_uint,I,U);cb(d,1,True,0);cb(d,1,False,0);sync(d,False);clicked=True
print(json.dumps({'pixel':hex(v&0xffffff),'hit':hex(hit),'clicked':clicked,**({'pointer':[rx.value,ry.value]} if len(sys.argv)>3 else {})}))
