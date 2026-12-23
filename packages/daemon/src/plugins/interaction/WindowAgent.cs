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

// One user-chosen HWND per process. No shell, arbitrary key chords, clipboard reads,
// desktop capture, or commands for changing the chosen target.
sealed class EdgeGlowForm : Form {
    Rectangle lastMonitor;
    public EdgeGlowForm() {
        FormBorderStyle=FormBorderStyle.None;ShowInTaskbar=false;TopMost=true;
        BackColor=TransparencyKey=Color.Magenta;Opacity=0.82;
        DoubleBuffered=true;StartPosition=FormStartPosition.Manual;
    }
    protected override bool ShowWithoutActivation {get{return true;}}
    protected override CreateParams CreateParams {
        get {var cp=base.CreateParams;cp.ExStyle|=0x080800A0;return cp;} // layered, click-through, no activate, toolwindow
    }
    public void SyncTo(Rectangle targetBounds) {
        var mon=Screen.FromRectangle(targetBounds).Bounds;
        if(mon!=lastMonitor){
            lastMonitor=mon;
            Bounds=mon;
            Invalidate();
        }
    }
    protected override void OnPaint(PaintEventArgs e) {
        var g=e.Graphics;
        int w=Width, h=Height;
        if(w<20||h<20)return;
        using(var pOuter=new Pen(Color.FromArgb(30,58,138),12))
        using(var pMid=new Pen(Color.FromArgb(29,78,216),7))
        using(var pGlow=new Pen(Color.FromArgb(59,130,246),4))
        using(var pCore=new Pen(Color.FromArgb(147,197,253),2)) {
            g.DrawRectangle(pOuter,0,0,w-1,h-1);
            g.DrawRectangle(pMid,1,1,w-3,h-3);
            g.DrawRectangle(pGlow,2,2,w-5,h-5);
            g.DrawRectangle(pCore,3,3,w-7,h-7);
        }
    }
}

sealed class HudForm : Form {
    readonly Label titleLabel;
    readonly Label statusLabel;
    readonly TextBox inputBox;
    readonly Button sendBtn;
    readonly Button stopSendBtn;
    readonly Action<string,string> onSend;
    readonly Action onStop;
    bool positioned;
    public bool IsRunning;
    public bool CanSteer;

    [DllImport("user32.dll")] static extern bool ReleaseCapture();
    [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, [MarshalAs(UnmanagedType.LPWStr)] string lParam);
    [DllImport("user32.dll")] static extern int SendMessage(IntPtr hWnd, int msg, int wParam, int lParam);

    public HudForm(Action<string,string> send, Action stop) {
        onSend=send;onStop=stop;
        FormBorderStyle=FormBorderStyle.None;ShowInTaskbar=false;TopMost=true;
        StartPosition=FormStartPosition.Manual;Size=new Size(364,128);
        BackColor=Color.FromArgb(15,23,42);ForeColor=Color.White;
        DoubleBuffered=true;Font=new Font("Microsoft YaHei UI",9);
        Padding=new Padding(10,8,10,8);

        var top=new Panel {Dock=DockStyle.Top,Height=24,BackColor=Color.Transparent,Cursor=Cursors.SizeAll};
        var dot=new Label {Text="●",ForeColor=Color.FromArgb(96,165,250),Width=16,Dock=DockStyle.Left,TextAlign=ContentAlignment.MiddleLeft};
        titleLabel=new Label {Text="电脑操作 · 等待指令",ForeColor=Color.FromArgb(219,234,254),Dock=DockStyle.Fill,AutoEllipsis=true,TextAlign=ContentAlignment.MiddleLeft,Cursor=Cursors.SizeAll};
        var stopBtn=new Button {Text="停止 F8",Dock=DockStyle.Right,Width=64,FlatStyle=FlatStyle.Flat,BackColor=Color.FromArgb(127,29,29),ForeColor=Color.White,Font=new Font("Microsoft YaHei UI",8),TabStop=false,Cursor=Cursors.Hand};
        stopBtn.FlatAppearance.BorderSize=0;
        stopBtn.Click+=delegate{onStop();};
        top.Controls.Add(titleLabel);top.Controls.Add(dot);top.Controls.Add(stopBtn);
        top.MouseDown+=DragStart;dot.MouseDown+=DragStart;titleLabel.MouseDown+=DragStart;

        statusLabel=new Label {Dock=DockStyle.Top,Height=34,ForeColor=Color.FromArgb(191,219,254),Text="就绪 · 可在此直接发新需求",Font=new Font("Microsoft YaHei UI",8.5f),AutoEllipsis=true,Padding=new Padding(0,3,0,2)};
        statusLabel.MouseDown+=DragStart;

        var bottom=new Panel {Dock=DockStyle.Bottom,Height=32,BackColor=Color.Transparent};
        inputBox=new TextBox {Dock=DockStyle.Fill,BackColor=Color.FromArgb(30,41,59),ForeColor=Color.White,BorderStyle=BorderStyle.FixedSingle};
        sendBtn=new Button {Text="发送",Dock=DockStyle.Right,Width=52,FlatStyle=FlatStyle.Flat,BackColor=Color.FromArgb(37,99,235),ForeColor=Color.White,Cursor=Cursors.Hand};
        sendBtn.FlatAppearance.BorderSize=0;
        stopSendBtn=new Button {Text="停+发",Dock=DockStyle.Right,Width=56,FlatStyle=FlatStyle.Flat,BackColor=Color.FromArgb(180,83,9),ForeColor=Color.White,Visible=false,Cursor=Cursors.Hand};
        stopSendBtn.FlatAppearance.BorderSize=0;
        var spacer=new Panel {Dock=DockStyle.Right,Width=4,BackColor=Color.Transparent};
        var spacer2=new Panel {Dock=DockStyle.Right,Width=4,BackColor=Color.Transparent};

        sendBtn.Click+=delegate{Submit("auto");};
        stopSendBtn.Click+=delegate{Submit("interrupt_and_send");};
        inputBox.KeyDown+=delegate(object sender,KeyEventArgs e){
            if(e.KeyCode==Keys.Enter && !e.Shift){
                e.SuppressKeyPress=true;
                Submit("auto");
            }
        };

        bottom.Controls.Add(inputBox);
        bottom.Controls.Add(spacer2);
        bottom.Controls.Add(stopSendBtn);
        bottom.Controls.Add(spacer);
        bottom.Controls.Add(sendBtn);

        Controls.Add(bottom);Controls.Add(statusLabel);Controls.Add(top);
    }
    protected override CreateParams CreateParams {
        get {var cp=base.CreateParams;cp.ExStyle|=0x00000080;return cp;} // WS_EX_TOOLWINDOW
    }
    protected override void OnShown(EventArgs e) {
        base.OnShown(e);
        try { SendMessage(inputBox.Handle, 0x1501, new IntPtr(1), "直接向当前会话发新需求…"); } catch {}
    }
    protected override void OnPaint(PaintEventArgs e) {
        base.OnPaint(e);
        using(var border=new Pen(Color.FromArgb(59,130,246),2)) {
            e.Graphics.DrawRectangle(border,1,1,Width-3,Height-3);
        }
    }
    void DragStart(object sender,MouseEventArgs e) {
        if(e.Button==MouseButtons.Left){
            ReleaseCapture();
            SendMessage(Handle,0xA1,2,0);
        }
    }
    void Submit(string mode) {
        string text=inputBox.Text==null?"":inputBox.Text.Trim();
        if(text.Length==0)return;
        inputBox.Text="";
        statusLabel.Text=mode=="interrupt_and_send"?"正在停止并发送新需求…":"正在发送新需求…";
        onSend(text,mode);
    }
    public void Redisplay(Rectangle bounds){positioned=false;ParkOnMonitor(bounds);Show();BringToFront();}
    public void ParkOnMonitor(Rectangle targetBounds) {
        if(positioned)return;
        positioned=true;
        var area=Screen.FromRectangle(targetBounds).WorkingArea;
        Location=new Point(area.Right-Width-20,area.Bottom-Height-20);
    }
    public void UpdateState(string tool,string caption,bool hasRunning,bool running,bool hasSteer,bool steer,string notice) {
        if(hasRunning)IsRunning=running;
        if(hasSteer)CanSteer=steer;
        if(!string.IsNullOrEmpty(tool))titleLabel.Text=tool;
        if(!string.IsNullOrEmpty(notice))statusLabel.Text=notice;
        else if(!string.IsNullOrEmpty(caption))statusLabel.Text=caption;
        bool needStopSend=IsRunning && !CanSteer;
        stopSendBtn.Visible=needStopSend;
        sendBtn.Text=IsRunning && CanSteer?"追加":"发送";
    }
}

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
    [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int nCmdShow);
    [DllImport("user32.dll")] static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] static extern bool ReleaseCapture();
    [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, [MarshalAs(UnmanagedType.LPWStr)] string lParam);
    [DllImport("user32.dll")] static extern int SendMessage(IntPtr hWnd, int msg, int wParam, int lParam);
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
    readonly EdgeGlowForm glow;
    readonly HudForm hud;
    int x=24, y=24;
    string caption="等待指令";
    string toolLabel="电脑操作 · 等待指令";
    static readonly Dictionary<string,ushort> KeysByName = new Dictionary<string,ushort> {
        {"Enter",13},{"Escape",27},{"Tab",9},{"Backspace",8},{"Delete",46},{"Left",37},{"Right",39},
        {"Up",38},{"Down",40},{"PageUp",33},{"PageDown",34},{"Home",36},{"End",35}
    };

    static IntPtr Choose(string sessionId) {
        var handles=new List<IntPtr>();
        using(var picker=new Form { Text="HarnessMate · 允许电脑操作", Width=560, Height=410, TopMost=true,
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
            var notice=new Label {Dock=DockStyle.Top,Height=106, Padding=new Padding(10),UseMnemonic=false,
                Text="会话 "+sessionId+"\n仅授权一个窗口。截图和控件将发给当前模型，模型可移动鼠标、单击、滚动、输入、复制粘贴和读取选区。请避开敏感内容。F8 立即停止，最长 15 分钟。"};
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
        DoubleBuffered=true;Size=new Size(280,86);StartPosition=FormStartPosition.Manual;
        Font=new Font("Microsoft YaHei UI",9);
        glow=new EdgeGlowForm();
        hud=new HudForm(
            delegate(string text,string mode){
                Reply(new {userInput=text,mode=mode});
            },
            delegate{
                Close();
            }
        );
    }
    protected override void OnFormClosed(FormClosedEventArgs e) {
        try { glow.Close(); } catch {}
        try { hud.Close(); } catch {}
        base.OnFormClosed(e);
    }
    protected override bool ShowWithoutActivation {get{return true;}}
    protected override CreateParams CreateParams {
        get {var cp=base.CreateParams;cp.ExStyle|=0x080800A0;return cp;} // layered, click-through, no activate
    }
    bool left,above;
    protected override void OnPaint(PaintEventArgs e) {
        int dx=left?Width-1:0, dy=above?Height-1:0, sx=left?-1:1, sy=above?-1:1;
        Point[] arrow={new Point(dx,dy),new Point(dx+21*sx,dy+10*sy),new Point(dx+12*sx,dy+13*sy),new Point(dx+8*sx,dy+24*sy)};
        using(var fill=new SolidBrush(Color.FromArgb(37,99,235)))
        using(var rim=new Pen(Color.FromArgb(147,197,253),1.5f)) {
            e.Graphics.FillPolygon(fill,arrow);e.Graphics.DrawPolygon(Pens.White,arrow);
            var box=new Rectangle(left?0:21,above?0:18,Width-21,Height-18);
            e.Graphics.FillRectangle(fill,box);
            e.Graphics.DrawRectangle(rim,box.X,box.Y,box.Width-1,box.Height-1);
            box.Inflate(-8,-5);
            TextRenderer.DrawText(e.Graphics,toolLabel+"\n"+caption,Font,box,Color.White,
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
        glow.SyncTo(r);
        hud.ParkOnMonitor(r);
    }
    static void Reply(object result) {Console.WriteLine(Json.Serialize(result));Console.Out.Flush();}
    AutomationElement FocusInTarget(AutomationElement root) {
        if(GetForegroundWindow()!=target)return null;
        var focus=AutomationElement.FocusedElement;
        var node=focus;
        for(int i=0;node!=null&&i<48;i++){
            if(node.Current.IsPassword)return null;
            if(Automation.Compare(node,root))return focus;
            node=TreeWalker.RawViewWalker.GetParent(node);
        }
        return null;
    }
    void Selection() {
        var focus=FocusInTarget(AutomationElement.FromHandle(target));
        object pattern;
        if(focus==null||!focus.TryGetCurrentPattern(TextPattern.Pattern,out pattern))throw new Exception("当前窗口未提供可读选区");
        var ranges=((TextPattern)pattern).GetSelection();
        string selected=ranges.Length==0?"":ranges[0].GetText(12000);
        RequireFocus();
        BoundsOfTarget();
        Reply(new {text=selected});
    }
    void Snapshot(Rectangle r,Dictionary<string,object> msg) {
        Rectangle crop=new Rectangle(0,0,r.Width,r.Height);
        if(msg.ContainsKey("region")){
            var area=(Dictionary<string,object>)msg["region"];
            var part=new Rectangle((int)area["x"],(int)area["y"],(int)area["w"],(int)area["h"]);
            if(part.Width<1||part.Height<1||!crop.Contains(part))throw new Exception("截图区域越界");
            crop=part;
        }
        if ((long)r.Width*r.Height>20000000)throw new Exception("窗口过大，请先缩小");
        string jpeg=null;
        if(!msg.ContainsKey("image") || Convert.ToBoolean(msg["image"]))
        using(var frame=new Bitmap(r.Width,r.Height)) {
            bool ok;
            using(var g=Graphics.FromImage(frame)) {
                var dc=g.GetHdc();
                try {ok=PrintWindow(target,dc,3);} finally {g.ReleaseHdc(dc);}
            }
            if(ok)using(var stream=new MemoryStream()) {
                using(var clipped=frame.Clone(crop,frame.PixelFormat))clipped.Save(stream,ImageFormat.Jpeg);
                if(stream.Length<4000000)jpeg=Convert.ToBase64String(stream.ToArray());
            }
        }
        var controls=new List<object>();
        var others=new List<object>();
        try {
            var root=AutomationElement.FromHandle(target);
            var walker=TreeWalker.ControlViewWalker;
            var queue=new Queue<AutomationElement>();
            var focused=FocusInTarget(root);
            if(focused!=null){
                var p=focused;
                for(int i=0;p!=null&&i<5&&!Automation.Compare(p,root);i++){
                    queue.Enqueue(p);
                    p=walker.GetParent(p);
                }
            }
            queue.Enqueue(root);
            int visited=0;
            var seen=new HashSet<string>();
            while(queue.Count>0 && controls.Count<90 && visited<700) {
                var parent=queue.Dequeue();
                AutomationElement node;
                try { node=walker.GetFirstChild(parent); } catch (Exception) { continue; }
                while(node!=null && visited++<700 && controls.Count<90) {
                    AutomationElement next=null;
                    try { next=walker.GetNextSibling(node); } catch (Exception) { next=null; }
                    try {
                        var info=node.Current;
                        if(info.IsOffscreen||info.IsPassword)continue;
                        int[] runtimeId=null;
                        try { runtimeId=node.GetRuntimeId(); } catch (Exception) { runtimeId=null; }
                        if(runtimeId!=null && runtimeId.Length>0 && !seen.Add(string.Join(".",runtimeId)))continue;
                        queue.Enqueue(node);
                        var b=info.BoundingRectangle;
                        if(b.IsEmpty||b.Width<1||b.Height<1) continue;
                        int cx=(int)(b.Left+b.Width/2)-r.Left, cy=(int)(b.Top+b.Height/2)-r.Top;
                        if(!crop.Contains(cx,cy))continue;
                        var name=(info.Name??"").Trim();
                        var type=info.ControlType;
                        if(name.Length==0 && type!=ControlType.Edit && type!=ControlType.Button)continue;
                        if(name.Length>100)name=name.Substring(0,100);
                        bool priority=info.HasKeyboardFocus || type==ControlType.Button || type==ControlType.Edit ||
                            type==ControlType.MenuItem || type==ControlType.ComboBox || type==ControlType.CheckBox ||
                            (info.IsKeyboardFocusable&&type!=ControlType.TabItem);
                        (priority?controls:others).Add(new {x=cx,y=cy,role=info.LocalizedControlType,label=name});
                    } catch (Exception) {
                        /* Skip transient/broken UIA elements and keep scanning siblings. */
                    } finally {
                        node=next;
                    }
                }
            }
        } catch (Exception) { /* A window can expose only pixels. */ }
        if(BoundsOfTarget()!=r)throw new Exception("窗口已移动，请重新读取");
        foreach(var other in others){if(controls.Count>=90)break;controls.Add(other);}
        Reply(new {text=Json.Serialize(new {width=r.Width,height=r.Height,region=new{x=crop.X,y=crop.Y,w=crop.Width,h=crop.Height},controls=controls}),jpeg=jpeg});
    }
    void RequireUserIdle() {
        foreach(int key in new[]{16,17,18,91,92,1,2,119})if(GetAsyncKeyState(key)<0)throw new Exception("用户正在操作，已暂停输入");
    }
    void FocusTarget() {
        IntPtr fg=GetForegroundWindow();
        if(fg==target)return;
        RequireUserIdle();
        uint fgPid;
        uint fgThread=fg!=IntPtr.Zero?GetWindowThreadProcessId(fg,out fgPid):0;
        uint me=GetCurrentThreadId();
        bool attachedFg=false;
        bool attachedTarget=false;
        try {
            if(fgThread!=0 && fgThread!=me)attachedFg=AttachThreadInput(me,fgThread,true);
            if(thread!=0 && thread!=me && thread!=fgThread)attachedTarget=AttachThreadInput(me,thread,true);
            ShowWindow(target,5);
            BringWindowToTop(target);
            SetForegroundWindow(target);
        } finally {
            if(attachedTarget)AttachThreadInput(me,thread,false);
            if(attachedFg)AttachThreadInput(me,fgThread,false);
        }
        for(int i=0;i<12 && GetForegroundWindow()!=target;i++)Thread.Sleep(40);
    }
    void RequireFocus() {
        if(GetForegroundWindow()!=target)throw new Exception("请将已授权窗口切到前台后重试");
        RequireUserIdle();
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
            if(msg.ContainsKey("showOverlay")){hud.Redisplay(BoundsOfTarget());return;}
            if(msg.ContainsKey("caption")||msg.ContainsKey("tool")||msg.ContainsKey("isRunning")||msg.ContainsKey("canSteer")||msg.ContainsKey("notice")){
                if(msg.ContainsKey("caption") && msg["caption"]!=null)caption=Convert.ToString(msg["caption"]);
                if(msg.ContainsKey("tool") && msg["tool"]!=null)toolLabel=Convert.ToString(msg["tool"]);
                bool hasRunning=msg.ContainsKey("isRunning");
                bool isRunning=hasRunning && Convert.ToBoolean(msg["isRunning"]);
                bool hasSteer=msg.ContainsKey("canSteer");
                bool canSteer=hasSteer && Convert.ToBoolean(msg["canSteer"]);
                string notice=msg.ContainsKey("notice") && msg["notice"]!=null?Convert.ToString(msg["notice"]):null;
                hud.UpdateState(toolLabel,caption,hasRunning,isRunning,hasSteer,canSteer,notice);
                Invalidate();
                if(!msg.ContainsKey("action"))return;
            }
            var action=(string)msg["action"];
            var r=BoundsOfTarget();
            if(action=="snapshot"){Snapshot(r,msg);return;}
            if(action=="selection"){Selection();return;}
            if(GetForegroundWindow()!=target)FocusTarget();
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
                var name=(string)msg["key"];
                if(name.Length==6 && name.StartsWith("Ctrl+",StringComparison.Ordinal) && "ALFCV".IndexOf(name[5])>=0){
                    ushort k=name[5];
                    Send(new[]{Key(17,0,0),Key(k,0,0),Key(k,0,2),Key(17,0,2)});
                } else {
                    ushort key=KeysByName[name];
                    uint flag=key>=33?1u:0u;
                    Send(new[]{Key(key,0,flag),Key(key,0,flag|2)});
                }
            } else throw new Exception("不支持的输入");
            Reply(new {text="OK. Use snapshot to inspect changes."});
        }catch(Exception e){Reply(new {error=e.Message});}
    }
    protected override void OnShown(EventArgs args) {
        base.OnShown(args);
        PositionOverlay(BoundsOfTarget());
        glow.Show();
        hud.Show();
        BringToFront();
        var timer=new System.Windows.Forms.Timer {Interval=180};
        timer.Tick+=delegate {try{PositionOverlay(BoundsOfTarget());}catch{Close();}};
        timer.Start();
        var title=new StringBuilder(260);GetWindowText(target,title,260);
        Reply(new {ready=true,title=title.ToString()});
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
