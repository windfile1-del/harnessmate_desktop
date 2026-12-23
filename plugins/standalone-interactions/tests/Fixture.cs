using System;
using System.IO;
using System.Diagnostics;
using System.Threading;
using System.Windows.Automation;
using System.Windows.Forms;
using System.Drawing;
using System.Runtime.InteropServices;

// Integration test only. Select only this process's unique, empty sample form,
// in the picker of the ephemeral test installation and synthetic session.
class Fixture : Form {
    protected override bool ShowWithoutActivation {get{return true;}}
    static AutomationElement Find(AutomationElement parent,string name) {
        return parent.FindFirst(TreeScope.Descendants,new PropertyCondition(AutomationElement.NameProperty,name));
    }
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr h, int msg,IntPtr w,string l);
    [DllImport("user32.dll", EntryPoint="SendMessageW")] static extern IntPtr Send(IntPtr h,int msg,IntPtr w,IntPtr l);
    [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr h);
    delegate bool EnumProc(IntPtr h,IntPtr state);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc callback,IntPtr state);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h,out uint pid);
    static IntPtr GetPicker(int processId) {
        IntPtr picker=IntPtr.Zero;
        EnumWindows(delegate(IntPtr h,IntPtr unused){
            uint pid;
            GetWindowThreadProcessId(h,out pid);
            if(pid==processId&&IsWindowVisible(h)&&AutomationElement.FromHandle(h).Current.Name=="HarnessMate · 允许电脑操作"){
                picker=h;return false;
            }
            return true;
        },IntPtr.Zero);
        return picker;
    }
    [STAThread] static void Main(string[] args) {
        string prefix=Path.GetFullPath(args[0]),id=args[1];
        if(!prefix.StartsWith(@"D:\",StringComparison.OrdinalIgnoreCase)||!prefix.Contains(@"\portable-check-")||!id.StartsWith("sess_"))return;
        var title="HarnessMate fixture "+Guid.NewGuid().ToString("N");
        using(var form=new Fixture{Text=title,Width=440,Height=250,Opacity=0.02,ShowInTaskbar=false,
            Location=new Point(60,90),StartPosition=FormStartPosition.Manual}) {
            form.Controls.Add(new Button{Text="Fixture button",Location=new Point(40,60),AutoSize=true});
            form.Shown+=delegate{
                Console.WriteLine("ready");Console.Out.Flush();
                new Thread(delegate(){
                    string status="";
                    for(int i=0;i<150;i++){
                        Thread.Sleep(160);
                        foreach(var p in Process.GetProcessesByName("WindowAgent")){
                            try {
                                if(!p.MainModule.FileName.StartsWith(prefix+@"\plugins\hm.external.computer-use\",StringComparison.OrdinalIgnoreCase))continue;
                                status="process";var h=GetPicker(p.Id);
                                if(h==IntPtr.Zero)continue;
                                status="picker";var dialog=AutomationElement.FromHandle(h);
                                if(dialog.Current.Name!="HarnessMate · 允许电脑操作")continue;
                                status="session";bool matched=false;
                                foreach(AutomationElement el in dialog.FindAll(TreeScope.Children,Condition.TrueCondition)){
                                    if(el.Current.Name.Replace("\r","").StartsWith("会话 "+id+"\n"))matched=true;
                                }
                                if(!matched)continue;
                                status="list";
                                var list=dialog.FindFirst(TreeScope.Children,new PropertyCondition(AutomationElement.ControlTypeProperty,ControlType.List));
                                if(list==null)continue;
                                var handle=new IntPtr(list.Current.NativeWindowHandle);
                                status="sample";
                                IntPtr index=SendMessage(handle,0x01A2,new IntPtr(-1),title);
                                if(index.ToInt32()<0)continue;
                                Send(handle,0x0186,index,IntPtr.Zero);
                                Send(h,0x0111,new IntPtr((1<<16)|(GetDlgCtrlID(handle)&65535)),handle);
                                status="accept";
                                Thread.Sleep(160);
                                var button=Find(dialog,"授权选定窗口");
                                if(button==null||!button.Current.IsEnabled)continue;
                                Send(new IntPtr(button.Current.NativeWindowHandle),0x00F5,IntPtr.Zero,IntPtr.Zero);
                                Console.WriteLine("selected");Console.Out.Flush();return;
                            }catch(Exception e){status=e.GetType().Name;}
                        }
                        if(i%10==0){Console.WriteLine("fixture check "+status);Console.Out.Flush();}
                    }
                }){IsBackground=true}.Start();
                new Thread(delegate(){
                    Console.ReadLine();form.BeginInvoke(new Action(form.Close));
                }){IsBackground=true}.Start();
            };
            Application.Run(form);
        }
    }
}
