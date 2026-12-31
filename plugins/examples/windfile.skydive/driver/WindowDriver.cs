// Independent Windows driver for the new Skydive plugin. .NET Framework 4.x.
// The parent broker separately grants one target/session. This process verifies
// foreground ownership, frame identity, bounds, and user pointer/key activity
// before any native input. It never raises windows or controls other targets.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;
using System.Windows.Automation;
using System.Windows.Forms;
using System.Threading;
using System.Collections.Concurrent;
using System.Security.Cryptography;

public static class SkydiveWindowDriver {
    [StructLayout(LayoutKind.Sequential)] struct Rect {public int Left,Top,Right,Bottom;}
    [StructLayout(LayoutKind.Sequential)] struct MonitorInfo {public int Size;public Rect Monitor,Work;public uint Flags;}
    [StructLayout(LayoutKind.Sequential)] struct Pt {public int X,Y;public Pt(int x,int y){X=x;Y=y;}}
    [StructLayout(LayoutKind.Sequential)] struct Input {public uint Type;public Data Payload;}
    [StructLayout(LayoutKind.Explicit)] struct Data {[FieldOffset(0)]public Mouse Mouse;[FieldOffset(0)]public Key Key;}
    [StructLayout(LayoutKind.Sequential)] struct Mouse {public int X,Y;public uint Delta,Flags,Time;public UIntPtr Extra;}
    [StructLayout(LayoutKind.Sequential)] struct Key {public ushort Code,Scan;public uint Flags,Time;public UIntPtr Extra;}
    delegate bool EnumProc(IntPtr hwnd,IntPtr state);
    [DllImport("user32.dll")]static extern bool EnumWindows(EnumProc cb,IntPtr state);
    [DllImport("user32.dll")]static extern bool IsWindow(IntPtr h);
    [DllImport("user32.dll")]static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")]static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")]static extern bool IsWindowEnabled(IntPtr h);
    [DllImport("user32.dll")]static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")]static extern IntPtr GetAncestor(IntPtr h,uint flag);
    [DllImport("user32.dll")]static extern IntPtr WindowFromPoint(Pt point);
    [DllImport("user32.dll")]static extern IntPtr GetWindow(IntPtr h,uint cmd);
    [DllImport("user32.dll")]static extern IntPtr MonitorFromRect(ref Rect rect,uint flags);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)]static extern bool GetMonitorInfo(IntPtr h,ref MonitorInfo info);
    [DllImport("user32.dll")]static extern bool GetWindowRect(IntPtr h,out Rect r);
    [DllImport("user32.dll")]static extern uint GetWindowThreadProcessId(IntPtr h,out uint pid);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)]static extern int GetWindowText(IntPtr h,StringBuilder value,int size);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)]static extern int GetClassName(IntPtr h,StringBuilder value,int size);
    [DllImport("user32.dll")]static extern bool GetCursorPos(out Pt p);
    [DllImport("user32.dll")]static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")]static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")]static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")]static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")]static extern int GetWindowLong(IntPtr h,int index);
    [DllImport("user32.dll")]static extern bool PrintWindow(IntPtr h,IntPtr dc,uint flags);
    [DllImport("user32.dll")]static extern bool GetWindowDisplayAffinity(IntPtr h,out uint affinity);
    [DllImport("user32.dll")]static extern uint SendInput(uint count,Input[] inputs,int size);
    [DllImport("user32.dll")]static extern IntPtr OpenInputDesktop(uint flags,bool inherit,uint access);
    [DllImport("user32.dll")]static extern bool CloseDesktop(IntPtr h);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)]static extern bool GetUserObjectInformation(IntPtr h,int index,StringBuilder value,int length,out int needed);
    [DllImport("dwmapi.dll")]static extern int DwmFlush();
    [DllImport("user32.dll")]static extern bool SetWindowDisplayAffinity(IntPtr h,uint affinity);
    [DllImport("dwmapi.dll")]static extern int DwmGetWindowAttribute(IntPtr h,int attr,out int value,int size);
    [DllImport("kernel32.dll")]static extern bool ProcessIdToSessionId(uint pid,out uint session);
    [DllImport("kernel32.dll")]static extern uint GetCurrentProcessId();
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer {MaxJsonLength=24*1024*1024,RecursionLimit=40};
    static string Selected;
    static Rectangle Last;
    static Pt LastPointer;
    static bool Observed,AtomicObserved;
    static Rectangle AtomicBounds;static Pt AtomicPointer;static string AtomicId;
    static GuideOverlay Overlay;
    static readonly Dictionary<string,ushort> Keys = new Dictionary<string,ushort> {
       {"Enter",13},{"Tab",9},{"Escape",27},{"Backspace",8},{"Delete",46},{"Left",37},{"Right",39},{"Up",38},{"Down",40},
       {"Home",36},{"End",35},{"PageUp",33},{"PageDown",34},{"Space",32}
    };
    static void Refuse(string error){throw new InvalidOperationException(error);}
    static void CheckDesktop(){
        uint session;
        if(!ProcessIdToSessionId(GetCurrentProcessId(),out session)||session==0)Refuse("DRIVER_NOT_INTERACTIVE");
        IntPtr desktop=OpenInputDesktop(0,false,1); // DESKTOP_READOBJECTS
        if(desktop==IntPtr.Zero)Refuse("DRIVER_SECURE_OR_LOCKED_DESKTOP");
        try{
          StringBuilder name=new StringBuilder(128);int size;
          if(!GetUserObjectInformation(desktop,2,name,name.Capacity*2,out size)||!String.Equals(name.ToString(),"Default",StringComparison.OrdinalIgnoreCase))
            Refuse("DRIVER_SECURE_OR_LOCKED_DESKTOP");
        }finally{CloseDesktop(desktop);}
    }
    static string Title(IntPtr h){StringBuilder s=new StringBuilder(260);GetWindowText(h,s,s.Capacity);return s.ToString();}
    static string ClassName(IntPtr h){StringBuilder s=new StringBuilder(260);GetClassName(h,s,s.Capacity);return s.ToString();}
    static bool Visible(IntPtr h){
        if(h==IntPtr.Zero||!IsWindow(h)||!IsWindowVisible(h)||IsIconic(h))return false;
        int cloak;try{if(DwmGetWindowAttribute(h,14,out cloak,4)==0&&cloak!=0)return false;}catch{}
        return true;
    }
    static Rectangle Box(IntPtr h){
        Rect r;if(!GetWindowRect(h,out r)||r.Right<=r.Left||r.Bottom<=r.Top)Refuse("DRIVER_TARGET_GONE");
        return Rectangle.FromLTRB(r.Left,r.Top,r.Right,r.Bottom);
    }
    // HWND plus process creation identity/thread/class. The same HWND from a
    // replacement process or changed target is never accepted as an old grant.
    static string Id(IntPtr h,out uint pid){
        uint tid=GetWindowThreadProcessId(h,out pid);
        if(tid==0||pid==0||pid==GetCurrentProcessId())return null;
        try{
            using(Process p=Process.GetProcessById((int)pid)){
                string cls=ClassName(h);
                // Hash class and thread, avoiding titles in tokens. Title may change while a user edits a document.
                uint hash=2166136261;
                unchecked{foreach(char v in cls)hash=(hash^v)*16777619;hash=(hash^tid)*16777619;}
                return "win:"+unchecked((ulong)h.ToInt64()).ToString("x",CultureInfo.InvariantCulture)+":"+pid.ToString(CultureInfo.InvariantCulture)+":"+p.StartTime.ToUniversalTime().Ticks.ToString("x",CultureInfo.InvariantCulture)+hash.ToString("x8",CultureInfo.InvariantCulture);
            }
        }catch{return null;}
    }
    static bool Restricted(IntPtr h){
        string name=(Title(h)+" "+ClassName(h)).ToLowerInvariant();
        if(name.Contains("credential")||name.Contains("windows security")||name.Contains("安全中心")||name.Contains("windows 安全")||
           name.Contains("credential dialog")||name.Contains("consent.exe")||name.Contains("logonui")||name.Contains("program manager")||name.Contains("shell_traywnd"))return true;
        uint owner;GetWindowThreadProcessId(h,out owner);
        try{using(Process process=Process.GetProcessById((int)owner)){
          string app=process.ProcessName.ToLowerInvariant();
          if(app=="cmd"||app=="powershell"||app=="pwsh"||app=="windowsterminal"||app=="conhost"||app=="regedit"||app=="taskmgr"||app=="credentialuibroker"||app=="consent"||app=="logonui")return true;
        }}catch{return true;}
        uint affinity;if(GetWindowDisplayAffinity(h,out affinity)&&affinity!=0)return true;
        return false;
    }
    static object Bounds(Rectangle r){return new{x=r.X,y=r.Y,width=r.Width,height=r.Height};}
    static List<object> List(){
        CheckDesktop();var result=new List<object>();
        EnumWindows(delegate(IntPtr h,IntPtr state){
            if(result.Count>=200)return false;
            try{
                if(!Visible(h)||Restricted(h))return true;
                string title=Title(h);if(String.IsNullOrWhiteSpace(title))return true;
                uint pid;string id=Id(h,out pid);
                if(id==null)return true;
                Rectangle r=Box(h);if(r.Width<1||r.Height<1||(long)r.Width*r.Height>20000000)return true;
                result.Add(new{id=id,pid=pid,title=title,bounds=Bounds(r),foreground=GetForegroundWindow()==h});
            }catch{}
            return true;
        },IntPtr.Zero);
        return result;
    }
    static IntPtr Verify(string id,out Rectangle b,bool allowOwnOverlay=false){
        CheckDesktop();
        if(id==null||!System.Text.RegularExpressions.Regex.IsMatch(id,"^win:[0-9a-f]+:[0-9]+:[0-9a-f]+$"))Refuse("DRIVER_INVALID_TARGET");
        if(Selected!=null&&Selected!=id)Refuse("DRIVER_TARGET_CHANGED");
        ulong raw=UInt64.Parse(id.Split(':')[1],NumberStyles.HexNumber,CultureInfo.InvariantCulture);
        IntPtr h=new IntPtr(unchecked((long)raw));uint pid;
        if(!Visible(h)||Id(h,out pid)!=id||Restricted(h))Refuse("DRIVER_TARGET_GONE_OR_RESTRICTED");
        if(GetAncestor(h,2)!=h||GetForegroundWindow()!=h||!IsWindowEnabled(h))Refuse("DRIVER_HUMAN_TAKEOVER_FOCUS");
        b=Box(h);
        Rectangle desktop=new Rectangle(GetSystemMetrics(76),GetSystemMetrics(77),GetSystemMetrics(78),GetSystemMetrics(79));
        if(!desktop.Contains(b)||(long)b.Width*b.Height>20000000)Refuse("DRIVER_TARGET_NOT_FULLY_VISIBLE");
        Rect nr=new Rect{Left=b.Left,Top=b.Top,Right=b.Right,Bottom=b.Bottom};IntPtr monitor=MonitorFromRect(ref nr,0);
        var mi=new MonitorInfo{Size=Marshal.SizeOf(typeof(MonitorInfo))};
        if(monitor==IntPtr.Zero||!GetMonitorInfo(monitor,ref mi)||!Rectangle.FromLTRB(mi.Monitor.Left,mi.Monitor.Top,mi.Monitor.Right,mi.Monitor.Bottom).Contains(b))Refuse("DRIVER_TARGET_SPANS_DISPLAYS");
        // Refuse intersecting visible foreign top-level windows (including
        // dialogs), rather than returning another window's pixels.
        IntPtr above=GetWindow(h,3); // GW_HWNDPREV
        for(int n=0;above!=IntPtr.Zero&&n<1000;n++,above=GetWindow(above,3)){
            if(!Visible(above))continue;
            if(allowOwnOverlay&&Overlay!=null&&Overlay.OwnHandle==above)continue;
            Rect r;if(GetWindowRect(above,out r)&&r.Right>r.Left&&r.Bottom>r.Top&&b.IntersectsWith(Rectangle.FromLTRB(r.Left,r.Top,r.Right,r.Bottom)))Refuse("DRIVER_TARGET_OCCLUDED");
        }
        if(above!=IntPtr.Zero)Refuse("DRIVER_Z_ORDER_UNAVAILABLE");
        Selected=id;return h;
    }
    static Pt Pointer(){Pt p;if(!GetCursorPos(out p))Refuse("DRIVER_POINTER_UNAVAILABLE");return p;}
    static bool Same(Pt a,Pt b){return a.X==b.X&&a.Y==b.Y;}
    static void RequireIdle(){
        if(!Same(Pointer(),LastPointer))Refuse("DRIVER_HUMAN_TAKEOVER_INPUT");
        for(int key=1;key<255;key++)
          if(GetAsyncKeyState(key)<0)Refuse("DRIVER_HUMAN_TAKEOVER_INPUT");
    }
    static AutomationElement Focus(IntPtr h){
        try{
            AutomationElement f=AutomationElement.FocusedElement;
            if(f==null)return null;
            if(f.Current.IsPassword)Refuse("DRIVER_PASSWORD_CONTROL");
            AutomationElement root=AutomationElement.FromHandle(h);
            var node=f;
            for(int i=0;node!=null&&i<32;i++){
                if(node.Current.IsPassword)Refuse("DRIVER_PASSWORD_CONTROL");
                if(Automation.Compare(node,root))return f;
                node=TreeWalker.RawViewWalker.GetParent(node);
            }
        }catch(InvalidOperationException e){if(e.Message.StartsWith("DRIVER_",StringComparison.Ordinal))throw;}
        catch{}
        return null;
    }
    static List<object> Elements(IntPtr h,Rectangle r){
        var result=new List<object>();var q=new Queue<AutomationElement>();
        try{
            Focus(h); // Password focus alone must never be exposed.
            var root=AutomationElement.FromHandle(h);
            if(root==null)return result;
            q.Enqueue(root);var walker=TreeWalker.ControlViewWalker;
            int visited=0;
            while(q.Count>0&&visited<700){
                var parent=q.Dequeue();AutomationElement node=null;
                try{node=walker.GetFirstChild(parent);}catch{continue;}
                while(node!=null&&visited++<700){
                    AutomationElement next=null;
                    try{next=walker.GetNextSibling(node);}catch{}
                    try{
                        var info=node.Current;
                        if(info.IsOffscreen)continue;
                        if(info.IsPassword)Refuse("DRIVER_PASSWORD_CONTROL");
                        q.Enqueue(node);
                        var b=info.BoundingRectangle;
                        int x=(int)(b.Left+b.Width/2)-r.X,y=(int)(b.Top+b.Height/2)-r.Y;
                        if(b.IsEmpty||x<0||y<0||x>=r.Width||y>=r.Height||result.Count>=120)continue;
                        string label=(info.Name??"").Trim();
                        if(label.Length>180)label=label.Substring(0,180);
                        if(label.Length==0&&info.ControlType!=ControlType.Edit&&info.ControlType!=ControlType.Button)continue;
                        result.Add(new{role=info.LocalizedControlType,label=label,x=x,y=y,width=(int)b.Width,height=(int)b.Height});
                    }catch(InvalidOperationException e){if(e.Message.StartsWith("DRIVER_",StringComparison.Ordinal))throw;}
                    catch{}finally{node=next;}
                }
            }
        }catch(InvalidOperationException e){if(e.Message.StartsWith("DRIVER_",StringComparison.Ordinal))throw;}
        catch{}
        return result;
    }
    static bool Black(Bitmap b){
        // Treat entirely sampled RGB-black as unavailable. This conservative
        // heuristic can refuse a legitimate blank black surface.
        int dx=Math.Max(1,b.Width/25),dy=Math.Max(1,b.Height/25);
        for(int y=0;y<b.Height;y+=dy)for(int x=0;x<b.Width;x+=dx){
          var c=b.GetPixel(x,y);if(c.R!=0||c.G!=0||c.B!=0)return false;
        }return true;
    }
    // Native guide surface lives on its own UI thread, but references only
    // the selected target and bounded window-local annotations. No focus.
    sealed class GuideOverlay : Form {
        IntPtr ownHandle;
        IntPtr target;
        string targetId,kind,label;
        Rectangle targetBox,shape;
        Point at;
        DateTime expires;
        bool active;
        System.Windows.Forms.Timer timer;
        GuideOverlay(){FormBorderStyle=FormBorderStyle.None;ShowInTaskbar=false;TopMost=true;
            StartPosition=FormStartPosition.Manual;BackColor=Color.Magenta;TransparencyKey=Color.Magenta;Text="Skydive AI Guide (click-through)";
            DoubleBuffered=true;Size=new Size(1,1);
        }
        public IntPtr OwnHandle {get{return ownHandle;}}
        protected override bool ShowWithoutActivation {get{return true;}}
        protected override CreateParams CreateParams {get{var cp=base.CreateParams;cp.ExStyle|=0x080800A0;return cp;}}
        public static GuideOverlay Create(){
            var signal=new ManualResetEventSlim(false);GuideOverlay form=null;Exception failure=null;
            var thread=new Thread(delegate(){
                try{
                    if(SetThreadDpiAwarenessContext(new IntPtr(-4))==IntPtr.Zero)Refuse("DRIVER_OVERLAY_DPI_UNAVAILABLE");
                    form=new GuideOverlay();var handle=form.Handle;form.ownHandle=handle;
                    // Best effort OS exclusion; capture still explicitly hides and flushes.
                    try{SetWindowDisplayAffinity(handle,0x11);}catch{}
                    form.timer=new System.Windows.Forms.Timer{Interval=120};
                    form.timer.Tick+=delegate{if(form.active&&!form.TargetValid())form.ClearLocal();};
                    form.timer.Start();signal.Set();Application.Run();
                    form.timer.Dispose();form.Dispose();
                }catch(Exception e){failure=e;try{signal.Set();}catch(ObjectDisposedException){}}
            });
            thread.IsBackground=true;thread.SetApartmentState(ApartmentState.STA);thread.Start();
            if(!signal.Wait(2000)){Console.Error.WriteLine("overlay initialization timeout");Environment.Exit(70);}
            signal.Dispose();
            if(failure!=null||form==null)Refuse("DRIVER_OVERLAY_UNAVAILABLE");
            return form;
        }
        void OnUi(Action command){
            var done=new ManualResetEventSlim(false);Exception failure=null;
            try{
                BeginInvoke(new Action(delegate{
                    try{command();}catch(Exception e){failure=e;}finally{done.Set();}
                }));
            }catch{Refuse("DRIVER_OVERLAY_UNAVAILABLE");}
            if(!done.Wait(1500)){
                // A late visual command must not reappear after revocation.
                Console.Error.WriteLine("overlay UI timeout");Environment.Exit(70);
            }
            done.Dispose();if(failure!=null)throw failure;
        }
        bool TargetValid(){
            if(!active||DateTime.UtcNow>=expires)return false;
            try{
                CheckDesktop();uint pid;
                if(!SkydiveWindowDriver.Visible(target)||GetForegroundWindow()!=target||Id(target,out pid)!=targetId||Box(target)!=targetBox||Restricted(target))return false;
                IntPtr above=GetWindow(target,3);
                for(int n=0;above!=IntPtr.Zero&&n<1000;n++,above=GetWindow(above,3)){
                    if(above==OwnHandle||!SkydiveWindowDriver.Visible(above))continue;
                    Rect r;if(GetWindowRect(above,out r)&&r.Right>r.Left&&r.Bottom>r.Top&&targetBox.IntersectsWith(Rectangle.FromLTRB(r.Left,r.Top,r.Right,r.Bottom)))return false;
                }
                return above==IntPtr.Zero;
            }catch{return false;}
        }
        void ClearLocal(){active=false;Hide();}
        public void Clear(){OnUi(ClearLocal);}
        public void HideForRead(){
            OnUi(delegate{if(Visible)Hide();});
            if(IsWindowVisible(OwnHandle))Refuse("DRIVER_OVERLAY_HIDE_UNCONFIRMED");
            try{DwmFlush();}catch{}
        }
        public void Restore(){
            OnUi(delegate{
                if(!TargetValid()){ClearLocal();return;}
                Bounds=targetBox;Show();Invalidate();Update();
                if(GetForegroundWindow()!=target){ClearLocal();Refuse("DRIVER_OVERLAY_FOCUS_CHANGED");}
            });
        }
        public bool ShowGuide(IntPtr hwnd,string id,Rectangle b,Dictionary<string,object> a){
            string k=Str(a,"kind");int x=Num(a,"x"),y=Num(a,"y"),ttl=Num(a,"ttlMs");
            if((k!="point"&&k!="rect"&&k!="text")||x<0||y<0||x>=b.Width||y>=b.Height||ttl<500||ttl>15000)Refuse("DRIVER_INVALID_GUIDE");
            string text=a.ContainsKey("text")?Str(a,"text"):"";
            if(text.Length>160)Refuse("DRIVER_INVALID_GUIDE");foreach(char ch in text)if(Char.IsControl(ch))Refuse("DRIVER_INVALID_GUIDE");
            Rectangle region=Rectangle.Empty;
            if(k=="rect"){
                int w=Num(a,"width"),h=Num(a,"height");
                if(w<1||h<1||(long)x+w>b.Width||(long)y+h>b.Height)Refuse("DRIVER_INVALID_GUIDE");
                region=new Rectangle(x,y,w,h);
            }
            bool shown=false;
            OnUi(delegate{
                ClearLocal();target=hwnd;targetId=id;targetBox=b;kind=k;label="AI GUIDE"+(text.Length>0?": "+text:"");shape=region;at=new Point(x,y);expires=DateTime.UtcNow.AddMilliseconds(ttl);active=true;
                if(!TargetValid()){ClearLocal();Refuse("DRIVER_OVERLAY_TARGET_DRIFT");}
                Bounds=b;Show();Invalidate();Update();shown=Visible&&GetForegroundWindow()==target;
                if(!shown)ClearLocal();
            });
            return shown;
        }
        protected override void OnPaint(PaintEventArgs args){
            base.OnPaint(args);if(!active)return;
            using(Pen pen=new Pen(Color.FromArgb(36,239,211),3)){
                if(kind=="point"){args.Graphics.DrawEllipse(pen,at.X-10,at.Y-10,20,20);args.Graphics.DrawLine(pen,at.X-7,at.Y,at.X+7,at.Y);args.Graphics.DrawLine(pen,at.X,at.Y-7,at.X,at.Y+7);}
                else if(kind=="rect")args.Graphics.DrawRectangle(pen,shape.X,shape.Y,Math.Max(1,shape.Width-1),Math.Max(1,shape.Height-1));
            }
            string caption=label??"AI GUIDE";Size extent=TextRenderer.MeasureText(caption,Font);
            int width=Math.Min(ClientSize.Width,extent.Width+12),height=Math.Min(ClientSize.Height,extent.Height+8);
            int lx=Math.Max(0,Math.Min(at.X+(kind=="text"?0:12),ClientSize.Width-width)),ly=Math.Max(0,Math.Min(at.Y+(kind=="text"?0:12),ClientSize.Height-height));
            Rectangle bubble=new Rectangle(lx,ly,width,height);
            using(var dark=new SolidBrush(Color.FromArgb(16,53,77)))args.Graphics.FillRectangle(dark,bubble);
            using(var teal=new SolidBrush(Color.FromArgb(36,239,211)))args.Graphics.FillRectangle(teal,lx,ly,width,Math.Min(2,height));
            TextRenderer.DrawText(args.Graphics,caption,Font,new Rectangle(lx+4,ly+3,Math.Max(1,width-8),Math.Max(1,height-5)),Color.White,TextFormatFlags.SingleLine|TextFormatFlags.EndEllipsis|TextFormatFlags.NoPrefix);
        }
    }
    static void ClearOverlay(){if(Overlay!=null)Overlay.Clear();}
    static object Guide(string id,Dictionary<string,object> bounds,Dictionary<string,object> annotation){
        ClearOverlay();Rectangle b;IntPtr h=Verify(id,out b);
        if(b.X!=Num(bounds,"x")||b.Y!=Num(bounds,"y")||b.Width!=Num(bounds,"width")||b.Height!=Num(bounds,"height"))Refuse("DRIVER_STALE_FRAME");
        if(Overlay==null)Overlay=GuideOverlay.Create();
        if(!Overlay.ShowGuide(h,id,b,annotation))Refuse("DRIVER_OVERLAY_UNAVAILABLE");
        return new{ok=true,visible=true,platform="win32-layered-noactivate"};
    }
    static void CheckVisiblePasswords(IntPtr h){
        Focus(h);
        // Avoid a full 700-element tree on every video tick; query the UIA
        // password property directly. A custom-rendered secret is still not
        // infallibly detectable, as with the existing snapshot path.
        try{
            AutomationElement root=AutomationElement.FromHandle(h);
            if(root==null)return;
            var passwords=root.FindAll(TreeScope.Descendants,new PropertyCondition(AutomationElement.IsPasswordProperty,true));
            foreach(AutomationElement p in passwords)if(!p.Current.IsOffscreen)Refuse("DRIVER_PASSWORD_CONTROL");
        }catch(InvalidOperationException e){if(e.Message.StartsWith("DRIVER_",StringComparison.Ordinal))throw;}
        catch{}
    }
    sealed class Frame : IDisposable {
        public string Id,Source,FrameHash,DataUrl;public Rectangle Bounds;public Pt Pointer;public Bitmap Bitmap;public byte[] RGB;
        public string[] Hashes;public List<object> Elements;public long CapturedAt,Sequence;public double CaptureMs,EncodeMs;
        public void Dispose(){if(Bitmap!=null){Bitmap.Dispose();Bitmap=null;}RGB=null;}
    }
    sealed class LiveStream {
        public bool Active,StopSent,PushContextFrames;public string Target,Id,Error;public int Fps;public long Sequence,Captured,Dropped,Changed,Consumed;
        public double Next,NextPush;public Rectangle Bounds;public Frame Latest;
    }
    static LiveStream Stream;
    static readonly Stopwatch Pace=Stopwatch.StartNew();
    static long Epoch(){return (DateTime.UtcNow.Ticks-621355968000000000L)/10000;}
    static string Hex(byte[] bytes){return BitConverter.ToString(bytes).Replace("-","").ToLowerInvariant();}
    static string Hash(byte[] rgb){using(var sha=SHA256.Create())return Hex(sha.ComputeHash(rgb));}
    static byte[] RawRgb(Bitmap bitmap){
        int w=bitmap.Width,h=bitmap.Height;var rgb=new byte[w*h*3];byte[] row=new byte[w*3];
        var data=bitmap.LockBits(new Rectangle(0,0,w,h),ImageLockMode.ReadOnly,PixelFormat.Format24bppRgb);
        try{
            for(int y=0;y<h;y++){
                Marshal.Copy(IntPtr.Add(data.Scan0,y*data.Stride),row,0,row.Length);
                int o=y*w*3;for(int n=0;n<row.Length;n+=3){rgb[o+n]=row[n+2];rgb[o+n+1]=row[n+1];rgb[o+n+2]=row[n];}
            }
        }finally{bitmap.UnlockBits(data);}
        return rgb;
    }
    static Dictionary<string,object> Tiles(Frame f,bool include){
        int w=f.Bounds.Width,h=f.Bounds.Height,cols=(w+31)/32,rows=(h+31)/32;
        var result=new Dictionary<string,object>{{"algorithm","sha256-rgb-tiles-v1"},{"tileSize",32},{"columns",cols},{"rows",rows},{"frameHash",f.FrameHash}};
        if(include){
            if(f.Hashes==null){
                var all=new string[cols*rows];byte[] tile=new byte[32*32*3];int index=0;
                using(var sha=SHA256.Create())for(int y=0;y<h;y+=32)for(int x=0;x<w;x+=32){
                    int tw=Math.Min(32,w-x)*3,th=Math.Min(32,h-y);
                    for(int row=0;row<th;row++)Buffer.BlockCopy(f.RGB,((y+row)*w+x)*3,tile,row*tw,tw);
                    all[index++]=Hex(sha.ComputeHash(tile,0,tw*th));
                }
                f.Hashes=all;
            }
            result["hashes"]=f.Hashes;
        }
        return result;
    }
    static Frame Acquire(string id,Dictionary<string,object> expectedPointer,bool elements,bool streamFast=false,Rectangle? expectedBounds=null){
        var clock=Stopwatch.StartNew();Bitmap bitmap=null;Frame captured=null;bool succeeded=false;
        if(Overlay!=null)Overlay.HideForRead();
        try{
            Rectangle r;IntPtr h=Verify(id,out r);if(expectedBounds.HasValue&&r!=expectedBounds.Value)Refuse("DRIVER_STREAM_TARGET_GEOMETRY_CHANGED");Pt p=Pointer();
            if(expectedPointer!=null){if(p.X!=Num(expectedPointer,"x")||p.Y!=Num(expectedPointer,"y"))Refuse("DRIVER_HUMAN_TAKEOVER_INPUT");for(int key=1;key<255;key++)if(GetAsyncKeyState(key)<0)Refuse("DRIVER_HUMAN_TAKEOVER_INPUT");}
            List<object> controls;
            if(elements)controls=Elements(h,r);else{CheckVisiblePasswords(h);controls=new List<object>();}
            bitmap=new Bitmap(r.Width,r.Height,PixelFormat.Format24bppRgb);
            string source="win32-printwindow";bool ok=false;
            // A live stream already requires a fully visible foreground
            // window. Fast composited per-window region reads avoid a
            // synchronous target PrintWindow call at every video tick.
            if(!streamFast)using(Graphics g=Graphics.FromImage(bitmap)){
                if((GetWindowLong(h,-20)&0x00080000)!=0)ok=false;
                else{IntPtr dc=g.GetHdc();try{ok=PrintWindow(h,dc,2);}finally{g.ReleaseHdc(dc);}}
            }
            if(streamFast||!ok||Black(bitmap)){
                Rectangle current;Verify(id,out current);if(current!=r)Refuse("DRIVER_STALE_FRAME");
                using(Graphics g=Graphics.FromImage(bitmap))g.CopyFromScreen(r.Location,Point.Empty,r.Size);
                source="win32-visible-window";if(Black(bitmap))Refuse("DRIVER_CAPTURE_UNAVAILABLE");
            }
            Rectangle check;Verify(id,out check);
            if(check!=r)Refuse(streamFast?"DRIVER_STREAM_TARGET_GEOMETRY_CHANGED":"DRIVER_STALE_FRAME");
            if(!Same(p,Pointer()))Refuse("DRIVER_HUMAN_TAKEOVER_INPUT");
            Focus(h);
            byte[] rgb=RawRgb(bitmap);
            captured=new Frame{Id=id,Bounds=r,Pointer=p,Bitmap=bitmap,RGB=rgb,FrameHash=Hash(rgb),Elements=controls,Source=source,CapturedAt=Epoch(),CaptureMs=clock.Elapsed.TotalMilliseconds};
            succeeded=true;bitmap=null;return captured;
        }finally{
            if(bitmap!=null)bitmap.Dispose();
            if(Overlay!=null){
                try{if(succeeded)Overlay.Restore();else Overlay.Clear();}
                catch{if(captured!=null)captured.Dispose();throw;}
            }
        }
    }
    static void Encode(Frame f){
        if(f.DataUrl!=null)return;
        var time=Stopwatch.StartNew();
        using(var image=new MemoryStream()){
            string mime="png";
            if(f.Sequence==0)f.Bitmap.Save(image,ImageFormat.Png);
            if(f.Sequence>0||image.Length>2*1024*1024){
                ImageCodecInfo jpeg=null;foreach(var encoder in ImageCodecInfo.GetImageEncoders())if(encoder.MimeType=="image/jpeg")jpeg=encoder;
                if(jpeg==null)Refuse("DRIVER_IMAGE_TOO_LARGE");
                foreach(long quality in new long[]{88,72,52,40}){
                    image.SetLength(0);image.Position=0;
                    using(var parameters=new EncoderParameters(1)){parameters.Param[0]=new EncoderParameter(System.Drawing.Imaging.Encoder.Quality,quality);f.Bitmap.Save(image,jpeg,parameters);}
                    if(image.Length<=2*1024*1024)break;
                }
                mime="jpeg";
            }
            if(image.Length>2*1024*1024)Refuse("DRIVER_IMAGE_TOO_LARGE");
            f.DataUrl="data:image/"+mime+";base64,"+Convert.ToBase64String(image.ToArray());f.EncodeMs=time.Elapsed.TotalMilliseconds;
        }
    }
    static Dictionary<string,object> StreamInfo(){
        if(Stream==null)return new Dictionary<string,object>{{"active",false}};
        var f=Stream.Latest;
        return new Dictionary<string,object>{{"active",Stream.Active},{"sequence",Stream.Sequence},{"captured",Stream.Captured},{"dropped",Stream.Dropped},{"changed",Stream.Changed},{"targetFps",Stream.Fps},{"pushContextFrames",Stream.PushContextFrames},{"error",Stream.Error},
         {"captureMs",f==null?(object)null:f.CaptureMs},{"capturedAt",f==null?(object)null:f.CapturedAt},{"ageMs",f==null?(object)null:Math.Max(0,Epoch()-f.CapturedAt)}};
    }
    static void PutFrame(Frame f){
        if(Stream==null||!Stream.Active)return;
        var old=Stream.Latest;
        if(old!=null){
            if(Stream.Consumed!=Stream.Sequence)Stream.Dropped++;
            if(old.FrameHash==f.FrameHash&&old.Bounds.Size==f.Bounds.Size){
                f.DataUrl=old.DataUrl;f.Hashes=old.Hashes;f.EncodeMs=old.EncodeMs;
            }else Stream.Changed++;
            old.Dispose();
        }else Stream.Changed++;
        Stream.Captured++;f.Sequence=++Stream.Sequence;Stream.Latest=f;
    }
    static void InvalidateLatest(){if(Stream!=null&&Stream.Latest!=null){Stream.Latest.Dispose();Stream.Latest=null;}if(Stream!=null)Stream.Next=0;}
    static void NotifyStreamStop(){
        Observed=false;AtomicObserved=false;
        if(Stream==null||Stream.StopSent)return;Stream.StopSent=true;
        Console.WriteLine(Json.Serialize(new{@event="streamState",streamId=Stream.Id,stream=StreamInfo()}));Console.Out.Flush();
    }
    static object FrameResult(Frame f,bool includeTiles,string delivery,string knownHash=null){
        bool unchanged=knownHash!=null&&String.Equals(knownHash,f.FrameHash,StringComparison.Ordinal);
        bool reused=f.DataUrl!=null;
        if(!unchanged)Encode(f);
        var info=StreamInfo();info["captureMs"]=f.CaptureMs;info["encodeMs"]=unchanged?0:f.EncodeMs;info["encodeReused"]=reused&&!unchanged;info["delivery"]=delivery;info["capturedAt"]=f.CapturedAt;info["ageMs"]=Math.Max(0,Epoch()-f.CapturedAt);info["sequence"]=f.Sequence;
        var result=new Dictionary<string,object>{{"targetId",f.Id},{"bounds",Bounds(f.Bounds)},{"width",f.Bounds.Width},{"height",f.Bounds.Height},{"foreground",true},{"elements",f.Elements},{"source",f.Source},{"pointer",new{x=f.Pointer.X,y=f.Pointer.Y}},{"tiles",Tiles(f,includeTiles&&!unchanged)},{"stream",info}};
        if(unchanged){result["unchanged"]=true;info["encodingSkipped"]=true;}else result["dataUrl"]=f.DataUrl;
        return result;
    }
    static void MaybePush(){
        if(Stream==null||!Stream.Active||!Stream.PushContextFrames||Stream.Latest==null||Pace.Elapsed.TotalMilliseconds<Stream.NextPush)return;
        Stream.NextPush=Pace.Elapsed.TotalMilliseconds+1000;
        Console.WriteLine(Json.Serialize(new{@event="streamFrame",streamId=Stream.Id,frame=FrameResult(Stream.Latest,false,"push")}));Console.Out.Flush();
    }
    static void TickStream(){
        if(Stream==null||!Stream.Active||Pace.Elapsed.TotalMilliseconds<Stream.Next)return;
        double due=Pace.Elapsed.TotalMilliseconds;
        try{PutFrame(Acquire(Stream.Target,null,false,true,Stream.Bounds));MaybePush();}
        catch(Exception e){Stream.Active=false;Stream.Error=e.Message.StartsWith("DRIVER_",StringComparison.Ordinal)?e.Message:"DRIVER_STREAM_CAPTURE_FAILED";InvalidateLatest();ClearOverlay();NotifyStreamStop();}
        finally{Stream.Next=Math.Max(due+1000.0/Stream.Fps,Pace.Elapsed.TotalMilliseconds);}
    }
    static object Capture(string id,Dictionary<string,object> expectedPointer,bool includeTiles,bool preferStream,bool includeElements,string knownHash,bool markModel){
        bool priorAtomic=AtomicObserved;Observed=false;AtomicObserved=false;Frame f=null;bool owned=false;
        try{
            if(preferStream){
                if(Stream==null||!Stream.Active||Stream.Target!=id)Refuse(Stream==null||String.IsNullOrEmpty(Stream.Error)?"DRIVER_STREAM_NOT_READY":Stream.Error);
                f=Stream.Latest;
                if(f==null||Epoch()-f.CapturedAt>500)Refuse("DRIVER_STREAM_STALE");
                Rectangle live;IntPtr h=Verify(id,out live,true);if(live!=f.Bounds)Refuse("DRIVER_STALE_FRAME");
                Focus(h);
                if(expectedPointer!=null){
                    Pt p=Pointer();int x=Num(expectedPointer,"x"),y=Num(expectedPointer,"y");
                    if(p.X!=x||p.Y!=y||f.Pointer.X!=x||f.Pointer.Y!=y)Refuse("DRIVER_HUMAN_TAKEOVER_INPUT");
                    for(int k=1;k<255;k++)if(GetAsyncKeyState(k)<0)Refuse("DRIVER_HUMAN_TAKEOVER_INPUT");
                }
                Stream.Consumed=Stream.Sequence;
            }else{
                bool live=Stream!=null&&Stream.Active&&Stream.Target==id;
                f=Acquire(id,expectedPointer,includeElements&&expectedPointer==null,live,live?(Rectangle?)Stream.Bounds:null);owned=true;
                if(Stream!=null&&Stream.Active&&Stream.Target==id){PutFrame(f);owned=false;Stream.Consumed=Stream.Sequence;if(expectedPointer!=null)Stream.Next=Math.Max(Stream.Next,Pace.Elapsed.TotalMilliseconds+150);}
            }
            var result=FrameResult(f,includeTiles,preferStream?"cached":"fresh",knownHash);
            Last=f.Bounds;LastPointer=f.Pointer;Observed=!(preferStream&&knownHash!=null&&knownHash==f.FrameHash);
            if(markModel){AtomicBounds=f.Bounds;AtomicPointer=f.Pointer;AtomicId=id;AtomicObserved=true;}else AtomicObserved=priorAtomic;
            return result;
        }finally{if(owned&&f!=null)f.Dispose();}
    }
    static string Str(Dictionary<string,object> obj,string name){object v;if(!obj.TryGetValue(name,out v)||!(v is string))Refuse("DRIVER_INVALID_REQUEST");return (string)v;}
    static int Num(Dictionary<string,object> obj,string name){object v;if(!obj.TryGetValue(name,out v)||!(v is int))Refuse("DRIVER_INVALID_REQUEST");return (int)v;}
    static Pt PointAt(Dictionary<string,object> a,string x,string y,Rectangle r){
        int px=Num(a,x),py=Num(a,y);
        if(px<0||py<0||px>=r.Width||py>=r.Height)Refuse("DRIVER_COORDINATES_OUT_OF_BOUNDS");
        return new Pt(r.X+px,r.Y+py);
    }
    static void CheckHit(IntPtr h,Pt p){if(GetAncestor(WindowFromPoint(p),2)!=h)Refuse("DRIVER_TARGET_OCCLUDED");}
    static Input M(uint flags,uint delta=0){return new Input{Type=0,Payload=new Data{Mouse=new Mouse{Flags=flags,Delta=delta}}};}
    static Input Move(Pt p){
        int w=GetSystemMetrics(78),h=GetSystemMetrics(79),x=p.X-GetSystemMetrics(76),y=p.Y-GetSystemMetrics(77);
        if(w<=1||h<=1||x<0||y<0||x>=w||y>=h)Refuse("DRIVER_COORDINATES_OUT_OF_BOUNDS");
        return new Input{Type=0,Payload=new Data{Mouse=new Mouse{X=(int)Math.Round(65535.0*x/(w-1)),Y=(int)Math.Round(65535.0*y/(h-1)),Flags=0xC001}}};
    }
    static Input K(ushort code,ushort scan,uint flags){return new Input{Type=1,Payload=new Data{Key=new Key{Code=code,Scan=scan,Flags=flags}}};}
    static void KeyPair(List<Input> inputs,ushort code,uint flags){inputs.Add(K(code,0,flags));inputs.Add(K(code,0,flags|2));}
    static object Execute(string id,Dictionary<string,object> bounds,Dictionary<string,object> action){
        AtomicObserved=false;ClearOverlay();InvalidateLatest();Rectangle r;IntPtr h=Verify(id,out r);
        if(!Observed||r!=Last||r.X!=Num(bounds,"x")||r.Y!=Num(bounds,"y")||r.Width!=Num(bounds,"width")||r.Height!=Num(bounds,"height"))Refuse("DRIVER_STALE_FRAME");
        Observed=false;RequireIdle();Focus(h);
        string kind=Str(action,"kind");var events=new List<Input>();var checks=new List<Pt>();
        if(kind=="click"||kind=="doubleClick"||kind=="move"||kind=="scroll"||kind=="drag"){
            Pt p=PointAt(action,"x","y",r);checks.Add(p);events.Add(Move(p));
            if(kind=="click"||kind=="doubleClick"){
                string btn=action.ContainsKey("button")?Str(action,"button"):"left";
                uint down,up;
                if(btn=="left"){down=2;up=4;}else if(btn=="right"){down=8;up=16;}else if(btn=="middle"){down=32;up=64;}else{Refuse("DRIVER_INVALID_BUTTON");return null;}
                for(int i=0;i<(kind=="doubleClick"?2:1);i++){events.Add(M(down));events.Add(M(up));}
            }else if(kind=="scroll"){
                int dx=Num(action,"dx"),dy=Num(action,"dy");if((dx==0&&dy==0)||Math.Max(Math.Abs((long)dx),Math.Abs((long)dy))>30)Refuse("DRIVER_INVALID_SCROLL");if(dx!=0)events.Add(M(0x1000,unchecked((uint)(120*dx))));if(dy!=0)events.Add(M(0x0800,unchecked((uint)(-120*dy))));
            }else if(kind=="drag"){
                Pt end=PointAt(action,"toX","toY",r);
                string btn=action.ContainsKey("button")?Str(action,"button"):"left";uint down,up;if(btn=="left"){down=2;up=4;}else if(btn=="right"){down=8;up=16;}else if(btn=="middle"){down=32;up=64;}else{Refuse("DRIVER_INVALID_BUTTON");return null;}
                events.Add(M(down));for(int k=1;k<=8;k++){Pt step=new Pt(p.X+(end.X-p.X)*k/8,p.Y+(end.Y-p.Y)*k/8);checks.Add(step);events.Add(Move(step));}
                events.Add(M(up));
            }
        }else if(kind=="type"){
            string value=Str(action,"text").Replace("\r\n","\n");
            if(value.Length==0||value.Length>2000)Refuse("DRIVER_INVALID_TEXT");
            foreach(char c in value){if(c==10||c==13){KeyPair(events,13,0);continue;}if(c==9){KeyPair(events,9,0);continue;}if(Char.IsControl(c))Refuse("DRIVER_INVALID_TEXT");events.Add(K(0,c,4));events.Add(K(0,c,6));}
        }else if(kind=="key"){
            string key=Str(action,"key");
            if(key.Length==6&&key.StartsWith("Ctrl+",StringComparison.Ordinal)&&"ALFZYS".IndexOf(key[5])>=0){
                events.Add(K(17,0,0));KeyPair(events,key[5],0);events.Add(K(17,0,2));
            }else if(key=="Shift+Tab"){events.Add(K(16,0,0));KeyPair(events,9,0);events.Add(K(16,0,2));}else{
                ushort code;if(!Keys.TryGetValue(key,out code))Refuse("DRIVER_INVALID_KEY");
                KeyPair(events,code,code>=33?1u:0u);
            }
        }else Refuse("DRIVER_INVALID_ACTION");
        Rectangle current;Verify(id,out current);
        if(current!=r)Refuse("DRIVER_STALE_FRAME");
        RequireIdle();var focus=Focus(h);if((kind=="type"||kind=="key")&&focus==null)Refuse("DRIVER_FOCUS_NOT_VERIFIABLE");foreach(Pt p in checks)CheckHit(h,p);
        if(GetForegroundWindow()!=h)Refuse("DRIVER_HUMAN_TAKEOVER_FOCUS");
        uint inserted=SendInput((uint)events.Count,events.ToArray(),Marshal.SizeOf(typeof(Input)));
        if(inserted!=events.Count){
            // Best effort release only keys/buttons we know we injected down;
            // never replay the action after an uncertain delivery.
            var release=new List<Input>();var heldKeys=new Dictionary<string,Input>();var heldButtons=new HashSet<uint>();
            for(int i=0;i<inserted&&i<events.Count;i++){
                Input e=events[i];if(e.Type==1){Key k=e.Payload.Key;string ident=k.Code+":"+k.Scan;
                    if((k.Flags&2)==0)heldKeys[ident]=K(k.Code,k.Scan,k.Flags|2);else heldKeys.Remove(ident);
                }else if(e.Type==0){uint f=e.Payload.Mouse.Flags;foreach(uint down in new uint[]{2,8,32}){if((f&down)!=0)heldButtons.Add(down);if((f&(down*2))!=0)heldButtons.Remove(down);}}
            }
            foreach(Input rls in heldKeys.Values)release.Add(rls);foreach(uint down in heldButtons)release.Add(M(down*2));
            if(release.Count>0)SendInput((uint)release.Count,release.ToArray(),Marshal.SizeOf(typeof(Input)));
            Refuse("DRIVER_UNCERTAIN_INPUT");
        }
        return new Dictionary<string,object>{{"ok",true},{"targetId",id},{"method","win32-sendinput"},{"effect","delivered_unverified"},{"foreground",GetForegroundWindow()==h}};
    }
    static Dictionary<string,object> Obj(Dictionary<string,object> input,string key){
        object v;if(!input.TryGetValue(key,out v)||!(v is Dictionary<string,object>))Refuse("DRIVER_INVALID_REQUEST");return (Dictionary<string,object>)v;
    }
    static bool Bool(Dictionary<string,object> m,string key){object a;return m.TryGetValue(key,out a)&&a is bool&&(bool)a;}
    static string FrameHash(Dictionary<string,object> m,string key){
        string value=Str(m,key);
        if(value.Length!=64)Refuse("DRIVER_INVALID_FRAME_HASH");
        foreach(char c in value)if(!((c>='0'&&c<='9')||(c>='a'&&c<='f')))Refuse("DRIVER_INVALID_FRAME_HASH");
        return value;
    }
    static object ConditionalExecute(string id,Dictionary<string,object> m){
        var clock=Stopwatch.StartNew();bool priorAtomic=AtomicObserved;Observed=false;AtomicObserved=false;Frame f=null;bool owned=false;long verifiedAt;double preflight;
        Dictionary<string,object> bounds=null,action=null;
        try{
            string expected=FrameHash(m,"expectedFrameHash");bounds=Obj(m,"bounds");action=Obj(m,"action");
            var p=Obj(m,"expectedPointer");Num(p,"x");Num(p,"y");
            var b=new Rectangle(Num(bounds,"x"),Num(bounds,"y"),Num(bounds,"width"),Num(bounds,"height"));
            if(b.Width<1||b.Height<1||(long)b.Width*b.Height>20000000)Refuse("DRIVER_INVALID_BOUNDS");
            if(!priorAtomic)Refuse("DRIVER_OBSERVE_FIRST");
            if(AtomicId!=id||AtomicBounds!=b||AtomicPointer.X!=Num(p,"x")||AtomicPointer.Y!=Num(p,"y"))Refuse("DRIVER_STALE_OR_USER_INPUT");
            bool live=Stream!=null&&Stream.Active;
            if(live&&(Stream.Target!=id||Stream.Bounds!=b))Refuse("DRIVER_STREAM_TARGET_GEOMETRY_CHANGED");
            ClearOverlay();f=Acquire(id,p,false,live,b);owned=true;
            preflight=clock.Elapsed.TotalMilliseconds;verifiedAt=f.CapturedAt;
            if(!String.Equals(f.FrameHash,expected,StringComparison.Ordinal)){
                if(live){PutFrame(f);owned=false;Stream.Consumed=Stream.Sequence;}
                // No input has occurred. A genuine fresh image, with full tiles,
                // is returned for replanning. Old observation remains invalid.
                var raw=FrameResult(f,true,"fresh");
                AtomicBounds=f.Bounds;AtomicPointer=f.Pointer;AtomicId=id;AtomicObserved=true;
                return new{ok=false,notStarted=true,stale=true,frame=raw,preflightMs=preflight};
            }
            Last=f.Bounds;LastPointer=f.Pointer;Observed=true;
        }catch(Exception e){
            Observed=false;AtomicObserved=false;
            return new{ok=false,notStarted=true,error=e.Message.StartsWith("DRIVER_",StringComparison.Ordinal)?e.Message:"DRIVER_NATIVE_ERROR",preflightMs=clock.Elapsed.TotalMilliseconds};
        }finally{if(owned&&f!=null)f.Dispose();}
        // One native dispatcher; no second RPC or encode on a match. Existing
        // input path rechecks identity, geometry, focus, hit and held inputs.
        // Once entering it, failures may be partial delivery and are thrown,
        // never mislabeled as a safe stale/no-input result.
        var actionClock=Stopwatch.StartNew();
        var result=(Dictionary<string,object>)Execute(id,bounds,action);
        result["preflightMs"]=preflight;result["actionMs"]=actionClock.Elapsed.TotalMilliseconds;result["verifiedAt"]=verifiedAt;
        return result;
    }
    static object Handle(Dictionary<string,object> m){
        string op=Str(m,"op");
        if(op=="list")return List();
        string id=Str(m,"targetId");
        if((op=="capture"||op=="execute"||op=="guide"||op=="conditionalExecute")&&Stream!=null&&!Stream.Active&&!String.IsNullOrEmpty(Stream.Error))Refuse(Stream.Error);
        if(op=="capture")return Capture(id,m.ContainsKey("expectedPointer")?Obj(m,"expectedPointer"):null,Bool(m,"includeTiles"),Bool(m,"preferStream"),Bool(m,"includeElements"),m.ContainsKey("knownFrameHash")?FrameHash(m,"knownFrameHash"):null,Bool(m,"markModel"));
        if(op=="conditionalExecute")return ConditionalExecute(id,m);
        if(op=="execute")return Execute(id,Obj(m,"bounds"),Obj(m,"action"));
        if(op=="guide")return Guide(id,Obj(m,"bounds"),Obj(m,"annotation"));
        if(op=="clearGuide"){if(Selected!=null&&Selected!=id)Refuse("DRIVER_TARGET_CHANGED");ClearOverlay();return new{ok=true,visible=false};}
        if(op=="streamStart"){
            int fps=Num(m,"fps");if(fps<1||fps>12)Refuse("DRIVER_INVALID_STREAM_FPS");
            object push;bool pushContextFrames=true;if(m.TryGetValue("pushContextFrames",out push)){if(!(push is bool))Refuse("DRIVER_INVALID_STREAM_PUSH_MODE");pushContextFrames=(bool)push;}
            Rectangle b;Verify(id,out b,true);InvalidateLatest();
            string sid=Str(m,"streamId");Guid guid;if(!Guid.TryParseExact(sid,"D",out guid))Refuse("DRIVER_INVALID_STREAM_ID");
            Observed=false;AtomicObserved=false;Stream=new LiveStream{Active=true,Target=id,Bounds=b,Fps=fps,Id=sid,PushContextFrames=pushContextFrames};TickStream();
            if(!Stream.Active)Refuse(Stream.Error);
            return new{ok=true,stream=StreamInfo()};
        }
        if(op=="streamStatus"){if(Selected!=null&&Selected!=id)Refuse("DRIVER_TARGET_CHANGED");return new{ok=true,stream=StreamInfo()};}
        if(op=="streamStop"){if(Selected!=null&&Selected!=id)Refuse("DRIVER_TARGET_CHANGED");if(Stream!=null)Stream.Active=false;InvalidateLatest();ClearOverlay();NotifyStreamStop();return new{ok=true,stream=StreamInfo()};}
        Refuse("DRIVER_INVALID_REQUEST");return null;
    }
    public static void Run(){
        try{if(SetThreadDpiAwarenessContext(new IntPtr(-4))==IntPtr.Zero)Refuse("DRIVER_PER_MONITOR_DPI_UNAVAILABLE");}
        catch{Console.WriteLine("{\"fatal\":\"DRIVER_PER_MONITOR_DPI_UNAVAILABLE\"}");return;}
        // Only request reader runs separately. Native actions and capture share
        // one dispatcher and one newest-frame slot; no unchecked backlog.
        using(var requests=new BlockingCollection<string>(2)){
            var reader=new Thread(delegate(){try{string line;while((line=Console.ReadLine())!=null)requests.Add(line);}catch{}finally{requests.CompleteAdding();}});
            reader.IsBackground=true;reader.Start();
            try{
                while(!requests.IsCompleted){
                    string line;
                    if(!requests.TryTake(out line,0)){
                        TickStream();
                        int wait=80;
                        if(Stream!=null&&Stream.Active)wait=Math.Max(0,Math.Min(wait,(int)Math.Ceiling(Stream.Next-Pace.Elapsed.TotalMilliseconds)));
                        if(!requests.TryTake(out line,wait))continue;
                    }
                    string reqId=null;
                    try{
                        if(line.Length>65536)Refuse("DRIVER_REQUEST_TOO_LARGE");
                        var m=Json.Deserialize<Dictionary<string,object>>(line);reqId=Str(m,"id");
                        Console.WriteLine(Json.Serialize(new{id=reqId,result=Handle(m)}));
                    }catch(Exception e){Console.WriteLine(Json.Serialize(new{id=reqId,error=e.Message.StartsWith("DRIVER_",StringComparison.Ordinal)?e.Message:"DRIVER_NATIVE_ERROR"}));}
                    Console.Out.Flush();
                    TickStream();
                }
            }finally{if(Stream!=null)Stream.Active=false;InvalidateLatest();ClearOverlay();}
        }
    }
}
