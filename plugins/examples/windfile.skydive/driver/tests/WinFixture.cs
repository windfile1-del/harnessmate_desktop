// Test-only self-authored Windows window; no user data or web content.
using System;
using System.Drawing;
using System.Windows.Forms;
using System.IO;
using System.Web.Script.Serialization;
using System.Runtime.InteropServices;
using System.Text;
public static class SkydiveWinFixture {
  [StructLayout(LayoutKind.Sequential)]struct Pt {public int X,Y;public Pt(int x,int y){X=x;Y=y;}}
  delegate bool EnumProc(IntPtr hwnd,IntPtr data);
  [DllImport("user32.dll")]static extern bool EnumWindows(EnumProc callback,IntPtr data);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)]static extern int GetWindowText(IntPtr h,StringBuilder text,int max);
  [DllImport("user32.dll")]static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")]static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")]static extern IntPtr WindowFromPoint(Pt pt);
  [DllImport("user32.dll")]static extern IntPtr GetAncestor(IntPtr h,uint flag);
  [DllImport("user32.dll")]static extern bool SetCursorPos(int x,int y);
  [DllImport("user32.dll")]static extern void mouse_event(uint flags,uint dx,uint dy,uint data,UIntPtr extra);
  [DllImport("user32.dll")]static extern IntPtr SetThreadDpiAwarenessContext(IntPtr ctx);
  [STAThread] public static void Main(string[] args){if(args.Length!=1)throw new ArgumentException("fixture state path required");Run(args[0]);}
  public static void Run(string state){
    SetThreadDpiAwarenessContext(new IntPtr(-4));
    Application.EnableVisualStyles();Application.SetCompatibleTextRenderingDefault(false);
    var form=new Form {Text="Skydive Safe Fixture",StartPosition=FormStartPosition.Manual,Location=new Point(45,55),ClientSize=new Size(500,320)};
    var other=new Form {Text="Skydive Other Fixture",StartPosition=FormStartPosition.Manual,Location=new Point(650,65),ClientSize=new Size(220,160),KeyPreview=true};
    var button=new Button {Text="Click fixture",Location=new Point(40,25),Size=new Size(210,55)};
    var edit=new TextBox {Location=new Point(40,105),Size=new Size(400,40),Font=new Font("Segoe UI",14)};
    var pad=new Panel {Location=new Point(40,180),Size=new Size(420,110),BackColor=Color.RoyalBlue,TabStop=true};
    var foreign=new Button {Text="Unselected sibling",Dock=DockStyle.Fill};
    other.Controls.Add(foreign);form.Controls.Add(button);form.Controls.Add(edit);form.Controls.Add(pad);
    int clicks=0,dragged=0,scrolled=0,otherInput=0,keyed=0,visualTick=0;bool animate=false,guideVisible=false,guideClickThrough=false,guideForegroundSafe=false;
    var json=new JavaScriptSerializer();
    string command=Path.Combine(Path.GetDirectoryName(state),Path.GetFileNameWithoutExtension(state)+".command");
    Action publish=delegate{
      if(form.IsDisposed)return;
      Point bp=button.PointToScreen(new Point(button.Width/2,button.Height/2));
      Point ep=edit.PointToScreen(new Point(edit.Width/2,edit.Height/2));
      Point pp=pad.PointToScreen(new Point(pad.Width/2,pad.Height/2));
      string data=json.Serialize(new{clicks=clicks,text=edit.Text,dragged=dragged,scrolled=scrolled,otherInput=otherInput,keyed=keyed,button=new[]{bp.X,bp.Y},entry=new[]{ep.X,ep.Y},canvas=new[]{pp.X,pp.Y},visualTick=visualTick,animating=animate,guideVisible=guideVisible,guideClickThrough=guideClickThrough,guideForegroundSafe=guideForegroundSafe});
      try{string tmp=state+".stage";File.WriteAllText(tmp,data);if(File.Exists(state))File.Replace(tmp,state,null);else File.Move(tmp,state);}catch(IOException){}
    };
    button.Click+=delegate{clicks++;publish();};edit.TextChanged+=delegate{keyed++;publish();};
    pad.MouseDown+=delegate{pad.Focus();};pad.MouseMove+=delegate(object sender,MouseEventArgs e){if(e.Button==MouseButtons.Left){dragged++;publish();}};
    pad.MouseWheel+=delegate{scrolled++;publish();};form.MouseWheel+=delegate{scrolled++;publish();};
    foreign.Click+=delegate{otherInput++;publish();};other.KeyDown+=delegate{otherInput++;publish();};
    var timer=new Timer {Interval=120};timer.Tick+=delegate{
      if(File.Exists(command)){
        string cmd;try{cmd=File.ReadAllText(command).Trim();File.Delete(command);}catch(IOException){return;}
        if(cmd=="focus-other")other.Activate();
        if(cmd=="focus-main")form.Activate();
        if(cmd=="resize")form.ClientSize=new Size(520,330);
        if(cmd=="animate")animate=true;
        if(cmd=="freeze")animate=false;
        if(cmd=="pixel-toggle"){visualTick++;pad.BackColor=visualTick%2==0?Color.RoyalBlue:Color.Gold;}
        if(cmd.StartsWith("probe-guide:")){
          var parts=cmd.Split(':');int px,py;
          if(parts.Length==4&&Int32.TryParse(parts[1],out px)&&Int32.TryParse(parts[2],out py)){
            guideVisible=false;
            EnumWindows(delegate(IntPtr handle,IntPtr ignored){
              var title=new StringBuilder(160);GetWindowText(handle,title,title.Capacity);
              if(IsWindowVisible(handle)&&title.ToString()=="Skydive AI Guide (click-through)")guideVisible=true;
              return true;
            },IntPtr.Zero);
            guideForegroundSafe=GetForegroundWindow()==form.Handle;
            guideClickThrough=GetAncestor(WindowFromPoint(new Pt(px,py)),2)==form.Handle;
            // Test-only: the real hit must resolve to our own isolated form,
            // and the point is its button, before we simulate a manual click.
            if(parts[3]=="click"&&guideVisible&&guideForegroundSafe&&guideClickThrough&&button.RectangleToScreen(button.ClientRectangle).Contains(px,py)){
              SetCursorPos(px,py);mouse_event(2,0,0,0,UIntPtr.Zero);mouse_event(4,0,0,0,UIntPtr.Zero);
            }
          }
        }
        if(cmd=="pointer-move")Cursor.Position=form.PointToScreen(new Point(25,30));
        if(cmd=="quit"){form.Close();return;}
      }
      if(animate){visualTick++;pad.BackColor=Color.FromArgb((visualTick*19)%255,(visualTick*41)%255,(visualTick*73)%255);}
      publish();
    };
    form.Shown+=delegate{other.Show();form.Activate();form.BringToFront();publish();timer.Start();};
    form.FormClosed+=delegate{timer.Stop();other.Close();};Application.Run(form);timer.Dispose();form.Dispose();other.Dispose();
  }
}
