using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;
using System.Windows.Forms;

// One user-chosen HWND per process. No shell, arbitrary key chords, clipboard,
// desktop capture, or commands for changing the chosen target.
sealed class WindowAgent : Form {
    delegate bool EnumProc(IntPtr h, IntPtr state);
    [StructLayout(LayoutKind.Sequential)] struct Rect { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc callback, IntPtr state);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder text, int size);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out Rect bounds);
    [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h, ref Point origin);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point p);
    [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr dc, uint flags);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x,int y);
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern uint SendInput(uint count, Input[] inputs, int size);

    [StructLayout(LayoutKind.Sequential)] struct Input { public uint Type; public Payload Data; }
    [StructLayout(LayoutKind.Explicit)] struct Payload {
        [FieldOffset(0)] public Mouse Mouse;
        [FieldOffset(0)] public Keyboard Key;
    }
    [StructLayout(LayoutKind.Sequential)] struct Mouse { public int X,Y,Delta; public uint Flags,Time; public UIntPtr Extra; }
    [StructLayout(LayoutKind.Sequential)] struct Keyboard { public ushort Code,Scan; public uint Flags,Time; public UIntPtr Extra; }

    static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength=8000000 };
    readonly IntPtr target;
    readonly uint pid;
    readonly uint thread;
    int x=24, y=24;
    string caption="等待指令";
    static readonly Dictionary<string,ushort> KeysByName = new Dictionary<string,ushort> {
        {"Enter",13},{"Escape",27},{"Tab",9},{"Backspace",8},{"Delete",46},{"Left",37},{"Right",39},
        {"Up",38},{"Down",40},{"PageUp",33},{"PageDown",34},{"Home",36},{"End",35}
    };

    static IntPtr Choose(string sessionId) {
        var handles=new List<IntPtr>();
        using(var picker=new Form { Text="HarnessMate · 允许电脑操作", Width=560, Height=422, TopMost=true,
            StartPosition=FormStartPosition.CenterScreen, Font=new Font("Microsoft YaHei UI",10), MinimizeBox=false, MaximizeBox=false }) {
            var list=new ListBox {Dock=DockStyle.Fill, IntegralHeight=false};
            EnumWindows(delegate(IntPtr h,IntPtr unused) {
                if (!IsWindowVisible(h) || IsIconic(h)) return true;
                var title=new StringBuilder(260);
                if (GetWindowText(h,title,260)>0 && title.ToString()!="Program Manager") {
                    handles.Add(h); list.Items.Add(title.ToString());
                }
                return true;
            },IntPtr.Zero);
            var notice=new Label {Dock=DockStyle.Top,Height=118, Padding=new Padding(10),UseMnemonic=false,
                Text="会话 "+sessionId+"\n仅授权一个窗口。截图显示在侧栏。开启模型操作后，当前模型可读取控件并移动鼠标、单击、滚动和输入。请避开敏感内容。F8 立即停止，最长 15 分钟。"};
            var accept=new Button {Text="授权选定窗口", Enabled=false, Dock=DockStyle.Bottom,Height=46, DialogResult=DialogResult.OK};
            list.SelectedIndexChanged+=delegate {accept.Enabled=list.SelectedIndex>=0;};
            picker.Controls.Add(list);picker.Controls.Add(notice);picker.Controls.Add(accept);
            return picker.ShowDialog()==DialogResult.OK && list.SelectedIndex>=0 ? handles[list.SelectedIndex] : IntPtr.Zero;
        }
    }
    WindowAgent(IntPtr h) {
        target=h;thread=GetWindowThreadProcessId(h,out pid);
        FormBorderStyle=FormBorderStyle.None;ShowInTaskbar=false;TopMost=true;
        BackColor=TransparencyKey=Color.Magenta;
        DoubleBuffered=true;Size=new Size(270,86);StartPosition=FormStartPosition.Manual;
        Font=new Font("Microsoft YaHei UI",9);
    }
    protected override bool ShowWithoutActivation {get{return true;}}
    protected override CreateParams CreateParams {
        get {var cp=base.CreateParams;cp.ExStyle|=0x080800A0;return cp;} // layered, click-through, no activate
    }
    bool left,above;
    protected override void OnPaint(PaintEventArgs e) {
        int dx=left?Width-1:0, dy=above?Height-1:0, sx=left?-1:1, sy=above?-1:1;
        Point[] arrow={new Point(dx,dy),new Point(dx+21*sx,dy+10*sy),new Point(dx+12*sx,dy+13*sy),new Point(dx+8*sx,dy+24*sy)};
        using(var fill=new SolidBrush(Color.FromArgb(5,99,84))) {
            e.Graphics.FillPolygon(fill,arrow);e.Graphics.DrawPolygon(Pens.White,arrow);
            var box=new Rectangle(left?0:21,above?0:18,Width-21,Height-18);
            e.Graphics.FillRectangle(fill,box);box.Inflate(-7,-4);
            TextRenderer.DrawText(e.Graphics,"F8 停止  ·  "+caption,Font,box,Color.White,
                TextFormatFlags.WordBreak|TextFormatFlags.EndEllipsis|TextFormatFlags.NoPrefix);
        }
    }
    Rectangle BoundsOfTarget() {
        uint current; Rect rect; Point pt=new Point();
        if (thread==0 || GetWindowThreadProcessId(target,out current)!=thread || current!=pid || !IsWindowVisible(target) ||
            IsIconic(target) || !GetClientRect(target,out rect) || !ClientToScreen(target,ref pt) || rect.Right<1 || rect.Bottom<1)
            throw new InvalidOperationException("目标窗口已关闭或最小化");
        return new Rectangle(pt.X,pt.Y,rect.Right,rect.Bottom);
    }
    void PositionOverlay(Rectangle r) {
        int px=r.X+Math.Min(x,r.Width-1),py=r.Y+Math.Min(y,r.Height-1);
        var monitor=Screen.FromPoint(new Point(px,py)).Bounds;
        left=px+Width>monitor.Right; above=py+Height>monitor.Bottom;
        Location=new Point(left?px-Width+1:px,above?py-Height+1:py);Invalidate();
    }
    static void Reply(object result) {Console.WriteLine(Json.Serialize(result));Console.Out.Flush();}
    void Snapshot(Rectangle r) {
        if ((long)r.Width*r.Height>20000000)throw new Exception("窗口过大，请先缩小");
        string jpeg=null;
        using(var frame=new Bitmap(r.Width,r.Height)) {
            bool ok;
            using(var g=Graphics.FromImage(frame)) {
                var dc=g.GetHdc();
                try {ok=PrintWindow(target,dc,3);} finally {g.ReleaseHdc(dc);}
            }
            if(ok)using(var stream=new MemoryStream()) {
                frame.Save(stream,ImageFormat.Jpeg);
                if(stream.Length<4000000)jpeg=Convert.ToBase64String(stream.ToArray());
            }
        }
        var controls=new List<object>();
        try {
            var root=AutomationElement.FromHandle(target);
            var walker=TreeWalker.ControlViewWalker;
            var queue=new Queue<AutomationElement>();queue.Enqueue(root);
            int visited=0;
            while(queue.Count>0 && controls.Count<90 && visited<350) {
                var parent=queue.Dequeue();
                for(var node=walker.GetFirstChild(parent);node!=null&&visited++<350&&controls.Count<90;node=walker.GetNextSibling(node)) {
                    var info=node.Current;
                    if(info.IsOffscreen||info.IsPassword)continue;
                    queue.Enqueue(node);
                    var b=info.BoundingRectangle;
                    if(b.IsEmpty||b.Width<1||b.Height<1) continue;
                    int cx=(int)(b.Left+b.Width/2)-r.Left, cy=(int)(b.Top+b.Height/2)-r.Top;
                    if(cx<0||cy<0||cx>=r.Width||cy>=r.Height)continue;
                    var name=info.Name??"";
                    if(name.Length>100)name=name.Substring(0,100);
                    controls.Add(new {x=cx,y=cy,role=info.LocalizedControlType,label=name});
                }
            }
        } catch (Exception) { /* A window can expose only pixels. */ }
        if(BoundsOfTarget()!=r)throw new Exception("窗口已移动，请重新读取");
        Reply(new {text=Json.Serialize(new {width=r.Width,height=r.Height,controls=controls}),jpeg=jpeg});
    }
    void RequireFocus() {
        if(GetForegroundWindow()!=target)throw new Exception("请将已授权窗口切到前台后重试");
        foreach(int key in new[]{16,17,18,91,92,1,2,119})if(GetAsyncKeyState(key)<0)throw new Exception("用户正在操作，已暂停输入");
    }
    void Send(Input[] inputs) {
        RequireFocus();
        if(SendInput((uint)inputs.Length,inputs,Marshal.SizeOf(typeof(Input)))!=inputs.Length)throw new Exception("系统拒绝输入");
    }
    static Input Key(ushort code,ushort scan,uint flags) {
        return new Input{Type=1,Data=new Payload{Key=new Keyboard{Code=code,Scan=scan,Flags=flags}}};
    }
    static Input Button(uint flags,int delta) {
        return new Input{Data=new Payload{Mouse=new Mouse{Flags=flags,Delta=delta}}};
    }
    void HandleLine(string line) {
        try {
            var msg=Json.Deserialize<Dictionary<string,object>>(line);
            if(msg.ContainsKey("caption")){caption=(string)msg["caption"];Invalidate();return;}
            var action=(string)msg["action"];
            var r=BoundsOfTarget();
            if(action=="snapshot"){Snapshot(r);return;}
            if(GetForegroundWindow()!=target){SetForegroundWindow(target);Thread.Sleep(80);}
            RequireFocus();
            r=BoundsOfTarget();
            if(action=="move"||action=="click"||action=="wheel") {
                int nx=(int)msg["x"],ny=(int)msg["y"];
                if(nx<0 || ny<0 || nx>=r.Width || ny>=r.Height)throw new Exception("坐标越界");
                x=nx;y=ny;PositionOverlay(r);Refresh();
                Point p=new Point(r.X+x,r.Y+y);
                if(GetAncestor(WindowFromPoint(p),2)!=target || !SetCursorPos(p.X,p.Y))throw new Exception("目标被遮挡");
                Thread.Sleep(45);
                if(Cursor.Position!=p || GetAncestor(WindowFromPoint(p),2)!=target || BoundsOfTarget()!=r)throw new Exception("鼠标或窗口已移动");
                if(action=="click")Send(new[]{Button(2,0),Button(4,0)});
                if(action=="wheel")Send(new[]{Button(0x0800,-(int)msg["deltaY"])});
            } else if(action=="text") {
                var batch=new List<Input>();
                foreach(char ch in (string)msg["text"]){
                    if(Char.IsControl(ch))throw new Exception("请使用单独按键");
                    batch.Add(Key(0,ch,4));batch.Add(Key(0,ch,6));
                }
                Send(batch.ToArray());
            } else if(action=="key") {
                ushort key=KeysByName[(string)msg["key"]];
                uint flag=key>=33?1u:0u;
                Send(new[]{Key(key,0,flag),Key(key,0,flag|2)});
            } else throw new Exception("不支持的输入");
            Reply(new {text="OK. Use snapshot to inspect changes."});
        }catch(Exception e){Reply(new {error=e.Message});}
    }
    protected override void OnShown(EventArgs args) {
        base.OnShown(args);
        PositionOverlay(BoundsOfTarget());
        var timer=new System.Windows.Forms.Timer {Interval=180};
        timer.Tick+=delegate {try{PositionOverlay(BoundsOfTarget());}catch{Close();}};
        timer.Start();
        Reply(new {ready=true});
        new Thread(delegate(){
            string line;
            while((line=Console.ReadLine())!=null){
                string copy=line;
                try{BeginInvoke(new Action(delegate{HandleLine(copy);}));}catch{return;}
            }
            Environment.Exit(0);
        }){IsBackground=true}.Start();
    }
    [STAThread] static void Main(string[] args) {
        if(args.Length!=1)return;
        // WinExe has redirected handles but no console code page.
        Console.SetIn(new StreamReader(Console.OpenStandardInput(),new UTF8Encoding(false)));
        Console.SetOut(new StreamWriter(Console.OpenStandardOutput(),new UTF8Encoding(false)){AutoFlush=true});
        SetThreadDpiAwarenessContext(new IntPtr(-4));Application.EnableVisualStyles();
        var deadline=DateTime.UtcNow.AddMinutes(15);
        new Thread(delegate(){
            while(GetAsyncKeyState(119)>=0 && DateTime.UtcNow<deadline)Thread.Sleep(25);
            Environment.Exit(0);
        }){IsBackground=true}.Start();
        IntPtr h=Choose(args[0]);
        if(h!=IntPtr.Zero)Application.Run(new WindowAgent(h));
    }
}
