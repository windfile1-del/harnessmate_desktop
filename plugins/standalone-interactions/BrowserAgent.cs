using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

// A single off-screen WebView2. No host objects, page messages or user-supplied scripts.
sealed class BrowserAgent : Form {
    readonly WebView2 view = new WebView2 { Dock=DockStyle.Fill };
    readonly JavaScriptSerializer json = new JavaScriptSerializer {MaxJsonLength=8000000};
    readonly int blockedPort;
    readonly string directory;
    bool loading;
    string loadError;
    CoreWebView2 Page { get { return view.CoreWebView2; } }
    protected override bool ShowWithoutActivation { get { return true; } }

    BrowserAgent(int port, string folder) {
        blockedPort=port;directory=folder;
        ShowInTaskbar=false;FormBorderStyle=FormBorderStyle.None;
        StartPosition=FormStartPosition.Manual;Location=new Point(-30000,-30000);
        ClientSize=new Size(560,640);AutoScaleMode=AutoScaleMode.None;
        Controls.Add(view);
    }
    bool Allowed(string address, bool resource) {
        Uri uri;
        if(!Uri.TryCreate(address,UriKind.Absolute,out uri))return false;
        if(resource && (uri.Scheme=="data"||uri.Scheme=="blob"||address=="about:blank"))return true;
        return (uri.Scheme=="https"||uri.Scheme=="http"||resource&&(uri.Scheme=="ws"||uri.Scheme=="wss"))
            && uri.Port!=blockedPort && String.IsNullOrEmpty(uri.UserInfo);
    }
    void Reply(object value) {Console.WriteLine(json.Serialize(value));Console.Out.Flush();}
    protected override async void OnShown(EventArgs e) {
        base.OnShown(e);
        try {
            var env=await CoreWebView2Environment.CreateAsync(null,directory,
                new CoreWebView2EnvironmentOptions("--disable-background-networking --disable-sync --disable-extensions --disable-background-timer-throttling"));
            var options=env.CreateCoreWebView2ControllerOptions();
            options.IsInPrivateModeEnabled=true;
            await view.EnsureCoreWebView2Async(env,options);
            Page.Settings.AreDevToolsEnabled=false;
            Page.Settings.AreHostObjectsAllowed=false;
            Page.Settings.IsWebMessageEnabled=false;
            Page.Settings.IsPasswordAutosaveEnabled=false;
            Page.Settings.IsGeneralAutofillEnabled=false;
            Page.Settings.AreDefaultContextMenusEnabled=false;
            Page.Settings.AreDefaultScriptDialogsEnabled=false;
            Page.NewWindowRequested+=(s,a)=>{a.Handled=true; if(Allowed(a.Uri,false))Page.Navigate(a.Uri);};
            Page.DownloadStarting+=(s,a)=>{a.Cancel=true;};
            Page.PermissionRequested+=(s,a)=>{a.State=CoreWebView2PermissionState.Deny;};
            Page.ScriptDialogOpening+=(s,a)=>{};
            Page.NavigationStarting+=(s,a)=>{
                if(!Allowed(a.Uri,false)){a.Cancel=true;return;}
                loading=true;loadError=null;
            };
            Page.NavigationCompleted+=(s,a)=>{
                loading=false;
                if(!a.IsSuccess)loadError=a.WebErrorStatus.ToString();
            };
            Page.AddWebResourceRequestedFilter("*",CoreWebView2WebResourceContext.All,CoreWebView2WebResourceRequestSourceKinds.All);
            Page.WebResourceRequested+=(s,a)=>{
                if(!Allowed(a.Request.Uri,true))a.Response=env.CreateWebResourceResponse(null,403,"Blocked","Content-Type: text/plain");
            };
            Page.ProcessFailed+=(s,a)=>{Reply(new {fatal="网页进程已退出，请重新连接"});Close();};
            Reply(new {ready=true});
            new Thread(delegate(){
                string line;
                while((line=Console.ReadLine())!=null){
                    string copy=line;
                    try{BeginInvoke(new Action(delegate{Act(copy);}));}catch{return;}
                }
                try{BeginInvoke(new Action(Close));}catch{}
            }){IsBackground=true}.Start();
        }catch(Exception ex){Reply(new {fatal="请检查 WebView2 运行时。"+ex.Message});Close();}
    }

    const string SnapshotScript=@"(() => {
      const controls=[];
      for(const el of document.querySelectorAll('a[href],button,input,textarea,select,[role=button],[role=link],[contenteditable=true],summary,[tabindex]')){
        const r=el.getBoundingClientRect(), x=Math.floor((Math.max(0,r.left)+Math.min(innerWidth,r.right))/2),
          y=Math.floor((Math.max(0,r.top)+Math.min(innerHeight,r.bottom))/2);
        if(!r.width||!r.height||x<0||y<0||x>=innerWidth||y>=innerHeight||!el.contains(document.elementFromPoint(x,y)))continue;
        const label=el.getAttribute('aria-label')||el.placeholder||el.labels?.[0]?.innerText||el.innerText||el.title||el.name||'';
        controls.push({role:el.getAttribute('role')||el.type||el.tagName.toLowerCase(),
          label:String(label).trim().slice(0,90),x,y,disabled:!!el.disabled,focused:el===document.activeElement});
        if(controls.length>=70)break;
      }
      return {width:innerWidth,height:innerHeight,scrollY,controls,text:(document.body?.innerText||'').slice(0,3200)};
    })()";
    async Task CapturePage(){
        if(String.IsNullOrEmpty(Page.Source)||Page.Source=="about:blank"){
            Reply(new {text=json.Serialize(new {width=view.Width,height=view.Height,url="about:blank",controls=new object[0],text="空白页，请使用 navigate 打开网址"})});
            return;
        }
        var info=json.Deserialize<Dictionary<string,object>>(await Page.ExecuteScriptAsync(SnapshotScript));
        if(info==null)throw new Exception("页面正在加载，请重新读取");
        info["url"]=Page.Source;info["title"]=Page.DocumentTitle;info["loading"]=loading;
        if(loadError!=null)info["loadError"]=loadError;
        using(var stream=new MemoryStream()){
            await Page.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Jpeg,stream);
            Reply(new {text=json.Serialize(info),jpeg=Convert.ToBase64String(stream.ToArray())});
        }
    }
    Task<string> Input(string method,object args) {
        return Page.CallDevToolsProtocolMethodAsync("Input."+method,json.Serialize(args));
    }
    static readonly Dictionary<string,int> Codes=new Dictionary<string,int> {
        {"Enter",13},{"Escape",27},{"Tab",9},{"Backspace",8},{"Delete",46},{"Left",37},{"Right",39},
        {"Up",38},{"Down",40},{"PageUp",33},{"PageDown",34},{"Home",36},{"End",35}
    };
    async void Act(string line) {
        try {
            var a=json.Deserialize<Dictionary<string,object>>(line);
            var action=(string)a["action"];
            switch(action) {
                case "snapshot": await CapturePage();return;
                case "navigate":
                    string url=(string)a["url"];
                    if(!Allowed(url,false))throw new Exception("仅支持 HTTP(S)，禁止访问宿主服务");
                    Page.Navigate(url);break;
                case "back":if(Page.CanGoBack)Page.GoBack();break;
                case "forward":if(Page.CanGoForward)Page.GoForward();break;
                case "reload":Page.Reload();break;
                case "text":await Input("insertText",new {text=(string)a["text"]});break;
                case "key":
                    string key=(string)a["key"];int code=Codes[key];
                    if(code>=37&&code<=40)key="Arrow"+key;
                    await Input("dispatchKeyEvent",new {type="keyDown",key,windowsVirtualKeyCode=code,text=key=="Enter"?"\r":""});
                    await Input("dispatchKeyEvent",new {type="keyUp",key,windowsVirtualKeyCode=code});break;
                case "move":case "click":case "wheel":
                    int x=(int)a["x"],y=(int)a["y"];
                    if(x<0||y<0||x>=view.Width||y>=view.Height)throw new Exception("坐标越界");
                    await Input("dispatchMouseEvent",new {type="mouseMoved",x,y});
                    if(action=="click"){
                        await Input("dispatchMouseEvent",new {type="mousePressed",button="left",clickCount=1,x,y});
                        await Input("dispatchMouseEvent",new {type="mouseReleased",button="left",clickCount=1,x,y});
                    } else if(action=="wheel"){
                        await Input("dispatchMouseEvent",new {type="mouseWheel",x,y,deltaX=0,deltaY=(int)a["deltaY"]});
                    }
                    break;
                default:throw new Exception("操作无效");
            }
            await Task.Delay(action=="move"?20:110);
            for(int i=0;i<35&&loading;i++)await Task.Delay(80);
            Reply(new {text="OK"});
        } catch(Exception ex){Reply(new {error=ex.Message});}
    }
    [STAThread] static void Main(string[] args) {
        Console.InputEncoding=new UTF8Encoding(false);Console.OutputEncoding=new UTF8Encoding(false);
        Application.EnableVisualStyles();
        Application.Run(new BrowserAgent(Int32.Parse(args[0]),args[1]));
    }
}
