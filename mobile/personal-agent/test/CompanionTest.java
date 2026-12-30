package mate.verification;
import android.app.AlertDialog;
import android.content.DialogInterface;
import android.os.Looper;
import android.view.*;
import android.widget.*;
import dev.wind.mate.companion.MateActivity;
import java.io.*;
import java.util.concurrent.TimeUnit;
import java.util.function.BooleanSupplier;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.*;
import org.robolectric.android.controller.ActivityController;
import org.robolectric.annotation.*;
import org.robolectric.shadows.*;
import static org.junit.Assert.*;

@RunWith(RobolectricTestRunner.class)
@Config(sdk=34,manifest=Config.NONE,instrumentedPackages={"dev.wind.mate.companion"},shadows={CompanionTest.TestVault.class})
@LooperMode(LooperMode.Mode.PAUSED)
public class CompanionTest {
    // A virtual Android framework has no hardware-backed Keystore. Only the
    // test key source is shadowed; the app performs real AES-GCM and SQL I/O.
    @Implements(className="dev.wind.mate.companion.Cache",isInAndroidSdk=false)
    public static class TestVault {
        static SecretKey testKey;
        @Implementation protected SecretKey key() throws Exception {
            if(testKey==null)testKey=KeyGenerator.getInstance("AES").generateKey();
            return testKey;
        }
    }
    private final BufferedReader control=new BufferedReader(new InputStreamReader(System.in));
    private void network(String command)throws Exception{
        System.out.println(command);
        System.out.flush();
        assertEquals("OK "+command,control.readLine());
    }
    private ActivityController<MateActivity> controller;
    private View body;
    private void open(){
        controller=Robolectric.buildActivity(MateActivity.class).setup();
        body=controller.get().getWindow().getDecorView();
    }
    private void close(){
        controller.pause().stop().destroy();
        controller=null;
    }
    private TextView find(View root,String text,boolean hint) {
        if(root instanceof TextView){
            TextView t=(TextView)root;
            CharSequence value=hint?t.getHint():t.getText();
            if(value!=null && value.toString().contains(text))return t;
        }
        if(root instanceof ViewGroup) {
            ViewGroup parent=(ViewGroup)root;
            for(int i=0;i<parent.getChildCount();i++) {
                TextView result=find(parent.getChildAt(i),text,hint);
                if(result!=null)return result;
            }
        }
        return null;
    }
    private void until(String label,BooleanSupplier success)throws Exception{
        long deadline=System.nanoTime()+TimeUnit.SECONDS.toNanos(35);
        while(System.nanoTime()<deadline){
            Shadows.shadowOf(Looper.getMainLooper()).idleFor(200,TimeUnit.MILLISECONDS);
            if(success.getAsBoolean())return;
            Thread.sleep(70);
        }
        fail("Timed out: "+label+"; toast="+ShadowToast.getTextOfLatestToast());
    }
    private void shown(String text)throws Exception{until(text,()->find(body,text,false)!=null);}
    private void click(String text)throws Exception{
        shown(text);
        TextView button=find(body,text,false);
        assertTrue(text+" disabled",button.isEnabled());
        assertTrue(text+" click",button.performClick());
    }
    private void fill(String hint,String text){
        EditText field=(EditText)find(body,hint,true);
        assertNotNull(hint,field);
        field.setText(text);
    }
    private void confirm()throws Exception{
        until("confirm dialog",()->ShadowAlertDialog.getLatestAlertDialog()!=null && ShadowAlertDialog.getLatestAlertDialog().isShowing());
        AlertDialog dialog=ShadowAlertDialog.getLatestAlertDialog();
        dialog.getButton(DialogInterface.BUTTON_POSITIVE).performClick();
    }
    @Test public void fromPairingToRevocation()throws Exception{
        String invite=control.readLine();
        open();
        try{
            shown("Mate 伴侣");
            fill("粘贴专属链接",invite);
            click("连接电脑");
            confirm();
            shown("desktop-before");
            System.out.println("PASS Robolectric MateActivity entry and confirmation, pinned transport, desktop history");
            fill("发消息给 Mate","native-screen");
            click("发送");
            shown("回声 · \"native-screen\"");
            System.out.println("PASS native input + send, shared response");
            close();open();
            shown("回声 · \"native-screen\"");
            shown("已同步");
            System.out.println("PASS activity recreation, encrypted link restore, SQLite history and resync");
            network("OFFLINE");
            shown("离线");
            fill("发消息给 Mate","queued-offline");
            click("发送");
            shown("离线");
            close();open();
            shown("回声 · \"native-screen\"");
            shown("离线");
            network("ONLINE");
            shown("回声 · \"queued-offline\"");
            shown("已同步");
            System.out.println("PASS offline send, cached history after offline recreation, reconnect and reply");
            fill("发消息给 Mate","HOLD");
            click("发送");
            click("任务");
            shown("执行中");
            click("停止任务");
            shown("已取消");
            System.out.println("PASS task list + stop from Android UI");
            click("断开");
            confirm();
            shown("Mate 伴侣");
            close();open();
            shown("Mate 伴侣");
            assertNull(find(body,"native-screen",false));
            System.out.println("PASS disconnect and fresh launch without old conversation");
        }finally{if(controller!=null)close();}
    }
}
