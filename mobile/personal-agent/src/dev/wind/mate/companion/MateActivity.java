package dev.wind.mate.companion;

import android.app.*;
import android.graphics.*;
import android.graphics.drawable.GradientDrawable;
import android.os.*;
import android.text.InputType;
import android.view.*;
import android.widget.*;
import dev.wind.mate.sync.MateSync;
import java.util.*;
import java.util.concurrent.*;
import org.json.*;

public final class MateActivity extends Activity {
    private final ExecutorService worker=Executors.newSingleThreadExecutor();
    private final Handler main=new Handler(Looper.getMainLooper());
    private Cache cache;
    private volatile MateSync.Link link;
    private LinearLayout root,feed;
    private TextView status;
    private ScrollView scroll;
    private EditText input;
    private Spinner targets;
    private Button schedule,send;
    private final ArrayList<String> targetIds=new ArrayList<>();
    private boolean active,running,jobs;
    private int limit=80;
    private long due;
    private String lastList="";
    private static final int BLUE=0xff165fc9,INK=0xff182b43,DIM=0xff586b82,PAPER=0xfff4f7fb;
    private final Runnable timer=()->refresh();

    private int dp(int n){return Math.round(n*getResources().getDisplayMetrics().density);}
    private void pad(View v,int x,int y){v.setPadding(dp(x),dp(y),dp(x),dp(y));}
    private void add(LinearLayout parent,View v,boolean grow){
        boolean row=parent.getOrientation()==LinearLayout.HORIZONTAL;
        int full=ViewGroup.LayoutParams.MATCH_PARENT,wrap=ViewGroup.LayoutParams.WRAP_CONTENT;
        parent.addView(v,new LinearLayout.LayoutParams(row?(grow?0:wrap):full,row?wrap:(grow?0:wrap),grow?1:0));
    }
    private LinearLayout line(LinearLayout parent){
        LinearLayout v=new LinearLayout(this);v.setGravity(Gravity.CENTER_VERTICAL);add(parent,v,false);return v;
    }
    private TextView label(LinearLayout parent,String value,int size,int color,boolean grow){
        TextView v=new TextView(this);v.setText(value);v.setTextSize(size);v.setTextColor(color);pad(v,8,6);add(parent,v,grow);return v;
    }
    private Button button(LinearLayout p,String value,Runnable listener){
        Button b=new Button(this);b.setText(value);b.setTextSize(14);b.setTextColor(BLUE);
        b.setMinWidth(0);b.setMinimumWidth(0);b.setAllCaps(false);pad(b,10,4);
        b.setOnClickListener(v->listener.run());add(p,b,false);return b;
    }
    private void show(String msg){Toast.makeText(this,msg,Toast.LENGTH_LONG).show();}
    @Override public void onCreate(Bundle saved){
        super.onCreate(saved);
        cache=new Cache(getApplicationContext());
        root=new LinearLayout(this);root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(PAPER);root.setFitsSystemWindows(true);
        root.setOnApplyWindowInsetsListener((v,insets)->{
            v.setPadding(dp(10),insets.getSystemWindowInsetTop()+dp(6),dp(10),insets.getSystemWindowInsetBottom()+dp(6));
            return insets;
        });
        setContentView(root);
        try{link=cache.readLink();}catch(Exception e){show("连接已失效，需重新配对");cache.clear();}
        if(link==null)pairing();else workspace();
    }
    @Override public void onResume(){super.onResume();active=true;refresh();}
    @Override public void onPause(){active=false;main.removeCallbacks(timer);super.onPause();}
    @Override public void onDestroy(){main.removeCallbacks(timer);worker.execute(()->cache.close());worker.shutdown();super.onDestroy();}
    private void pairing(){
        root.removeAllViews();
        label(root,"Mate 伴侣",26,INK,false).setTypeface(Typeface.DEFAULT_BOLD);
        label(root,"在电脑的个人 Agent 新建会话，进入管理 → 手机同步。复制两分钟内有效的一次性配对链接，在这里粘贴。请与电脑屏幕核对 HTTPS 地址和完整的证书指纹。",15,DIM,false);
        EditText code=new EditText(this);code.setSingleLine(true);code.setHint("粘贴专属链接");
        code.setInputType(InputType.TYPE_CLASS_TEXT|InputType.TYPE_TEXT_VARIATION_PASSWORD);
        code.setSaveEnabled(false);add(root,code,false);
        final Button connect=button(root,"连接电脑",()->{});
        connect.setOnClickListener(v->{
            String raw=code.getText().toString();
            final String[] target;
            try{target=MateSync.Link.preview(raw);}catch(Exception e){show("链接不完整，请重新复制");return;}
            new AlertDialog.Builder(this).setTitle("核对电脑屏幕")
                .setMessage(target[0]+"\n\nSHA-256\n"+target[1]+"\n\n只连接自己电脑生成的邀请。")
                .setNegativeButton("取消",null).setPositiveButton("一致，连接",(d,i)->{
            code.setText("");connect.setEnabled(false);
            worker.execute(()->{
                try{
                    MateSync.Link next=MateSync.Link.pair(raw);
                    cache.clear();cache.saveLink(next);
                    main.post(()->{if(!isDestroyed()){link=next;workspace();refresh();}});
                }catch(Exception e){main.post(()->{if(!isDestroyed()){show("无法配对，请检查网络、证书和链接有效期");connect.setEnabled(true);}});}
            });
            }).show();
        });
    }
    private void workspace(){
        root.removeAllViews();lastList="";due=0;jobs=false;limit=80;
        LinearLayout title=line(root);
        label(title,"Mate",24,BLUE,false).setTypeface(Typeface.DEFAULT_BOLD);
        status=label(title,"同步中",13,DIM,true);
        button(title,"断开",()->new AlertDialog.Builder(this).setTitle("断开连接？")
            .setMessage("清除此伴侣的本地缓存和待发队列，桌面记录保留。")
            .setNegativeButton("取消",null).setPositiveButton("断开",(d,i)->disconnect()).show());
        LinearLayout tabs=line(root);
        button(tabs,"对话",()->{jobs=false;limit=80;draw(true);});
        button(tabs,"任务",()->{jobs=true;limit=80;draw(true);});
        button(tabs,"更多记录",()->{limit+=80;draw(false);});
        button(tabs,"同步",this::refresh);
        scroll=new ScrollView(this);feed=new LinearLayout(this);feed.setOrientation(LinearLayout.VERTICAL);
        scroll.addView(feed);add(root,scroll,true);
        targets=new Spinner(this);add(root,targets,false);
        input=new EditText(this);input.setHint("发消息给 Mate");input.setMaxLines(5);input.setTextSize(16);
        add(root,input,false);
        LinearLayout buttons=line(root);
        schedule=button(buttons,"定时",this::plan);
        send=button(buttons,"发送",this::sendMessage);
        send.setEnabled(!cache.agent().isEmpty());
        draw(true);
    }
    private void plan(){
        if(due>0){due=0;schedule.setText("定时");return;}
        Calendar c=Calendar.getInstance();
        new DatePickerDialog(this,(v,y,m,d)->{
            c.set(y,m,d);
            new TimePickerDialog(this,(t,h,min)->{
                c.set(Calendar.HOUR_OF_DAY,h);c.set(Calendar.MINUTE,min);c.set(Calendar.SECOND,0);
                if(c.getTimeInMillis()<=System.currentTimeMillis()){show("请选择未来时间");return;}
                due=c.getTimeInMillis();schedule.setText("取消 "+stamp(due));
            },c.get(Calendar.HOUR_OF_DAY),c.get(Calendar.MINUTE),true).show();
        },c.get(Calendar.YEAR),c.get(Calendar.MONTH),c.get(Calendar.DAY_OF_MONTH)).show();
    }
    private void sendMessage(){
        String text=input.getText().toString().trim();
        if(text.length()<1||text.length()>16000){show("请输入 1 至 16000 字");return;}
        try{
            int position=targets.getSelectedItemPosition();
            String target=position<=0?null:targetIds.get(position);
            cache.enqueue(MateSync.send(cache.agent(),text,target,due,0));
            input.setText("");schedule.setText("定时");due=0;status.setText("待发送");refresh();
        }catch(Exception e){show("未能保存待发消息");}
    }
    private void disconnect(){
        final MateSync.Link old=link;link=null;main.removeCallbacks(timer);
        root.removeAllViews();label(root,"正在断开",16,DIM,false);
        worker.execute(()->{
            boolean failed=false;
            try{old.revoke();}catch(Exception e){failed=true;}
            cache.clear();
            final boolean notify=failed;
            main.post(()->{if(!isDestroyed()){if(notify)show("网络不可用，请同时从桌面撤销此连接");pairing();}});
        });
    }
    private void refresh(){
        if(!active||running||link==null||isDestroyed())return;
        main.removeCallbacks(timer);running=true;
        final MateSync.Link current=link;
        worker.execute(()->{
            long before=cache.cursor();boolean revoke=false,connected=false;String error=null;
            try{
                MateSync client=new MateSync(current);
                client.sync(cache);
                List<JSONObject> queue=cache.pending();
                for(JSONObject cmd:queue){
                    try{client.submit(cmd);}
                    catch(MateSync.Failure e){
                        if(e.status==401||e.status>=500||e.status==429)throw e;
                        error=e.getMessage();
                    }
                    cache.ack(cmd);
                }
                if(!queue.isEmpty())client.sync(cache);
                connected=true;
            }catch(MateSync.Failure e){
                revoke=e.status==401;
                if(revoke)cache.clear();
            }catch(Exception ignored){}
            final boolean removed=revoke,changed=before!=cache.cursor(),online=connected;
            final String warning=error;
            main.post(()->{
                running=false;
                if(isDestroyed()||link!=current)return;
                if(removed){link=null;pairing();show("连接已撤销或过期");return;}
                if(warning!=null)show(warning);
                if(changed||lastList.isEmpty())draw(true);
                send.setEnabled(!cache.agent().isEmpty());
                status.setText(online?(cache.paused()?"桌面已暂停":"已同步"):"离线 · 待重试");
                if(active)main.postDelayed(timer,online?2200:5000);
            });
        });
    }
    private String stamp(long time){return new java.text.SimpleDateFormat("MM-dd HH:mm",Locale.getDefault()).format(new Date(time));}
    private String translate(String state){
        switch(state){
            case "queued":return "排队中";case "scheduled":return "等待唤醒";case "done":return "已完成";
            case "cancelled":return "已取消";case "uncertain":return "需核对";case "failed":return "失败";
            case "stopping":return "正在停止";case "waiting":return "等待委派结果";default:return "执行中";
        }
    }
    private void draw(boolean jump){
        try{
            JSONArray options=cache.targets();
            if(!options.toString().equals(lastList)){
                lastList=options.toString();
                List<String> titles=new ArrayList<>();targetIds.clear();targetIds.add("");titles.add("Mate · 个人会话");
                for(int i=0;i<options.length();i++){JSONObject s=options.getJSONObject(i);targetIds.add(s.getString("id"));titles.add(s.getString("title"));}
                targets.setAdapter(new ArrayAdapter<>(this,android.R.layout.simple_spinner_dropdown_item,titles));
            }
            List<JSONObject> list=cache.history(jobs,limit);
            if(!jobs)Collections.reverse(list);
            feed.removeAllViews();
            if(list.isEmpty())label(feed,jobs?"还没有任务":"今天想完成什么？",18,DIM,false);
            for(JSONObject item:list){
                LinearLayout card=new LinearLayout(this);card.setOrientation(LinearLayout.VERTICAL);pad(card,10,6);
                boolean me="user".equals(item.optString("role"));
                GradientDrawable box=new GradientDrawable();box.setCornerRadius(dp(14));box.setColor(me?0xffe3efff:Color.WHITE);
                card.setBackground(box);add(feed,card,false);((LinearLayout.LayoutParams)card.getLayoutParams()).bottomMargin=dp(10);
                String state=item.optString("state");
                String who=jobs?(translate(state)+" · "+item.getJSONObject("target").getString("title")):
                    (me?"我":("system".equals(item.optString("role"))?"动态":"Mate"));
                label(card,who+"   "+stamp(item.getLong(jobs?"due":"at")),12,me?BLUE:DIM,false);
                label(card,item.optString("text"),16,INK,false).setTextIsSelectable(true);
                if(jobs&&!Arrays.asList("done","failed","uncertain","cancelled").contains(state)){
                    button(card,"停止任务",()->{
                        try{cache.enqueue(MateSync.cancel(cache.agent(),item.getString("id")));refresh();}
                        catch(Exception e){show("未能保存停止指令");}
                    });
                }
            }
            if(jump)scroll.post(()->scroll.fullScroll(jobs?View.FOCUS_UP:View.FOCUS_DOWN));
        }catch(Exception e){show("读取记录失败");}
    }
}
