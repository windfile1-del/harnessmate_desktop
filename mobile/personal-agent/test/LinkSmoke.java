import dev.wind.mate.sync.MateSync;
import java.io.*;
import java.util.*;
import org.json.*;

public final class LinkSmoke implements MateSync.Journal {
    private long offset;
    public long cursor(){return offset;}
    final Map<String,JSONObject> jobs=new HashMap<>();
    final List<String> replies=new ArrayList<>();
    public void apply(JSONObject page)throws Exception{
        JSONArray events=page.getJSONArray("events");
        for(int i=0;i<events.length();i++){
            JSONObject event=events.getJSONObject(i);
            if(event.has("task")){
                JSONObject job=event.getJSONObject("task");
                jobs.put(job.getString("id"),job);
            }else if("assistant".equals(event.optString("role")))replies.add(event.getString("text"));
        }
        offset=page.getLong("cursor");
    }
    public static void main(String[] args)throws Exception{
        String url=new BufferedReader(new InputStreamReader(System.in)).readLine();
        try{
            MateSync.Link.pair(url.substring(0,url.length()-1)+(url.endsWith("a")?"b":"a"));
            throw new AssertionError("incorrect fingerprint accepted");
        }catch(javax.net.ssl.SSLException expected){System.out.println("PASS wrong pin rejected before consuming invitation");}
        MateSync.Link link=MateSync.Link.pair(url);
        MateSync android=new MateSync(MateSync.Link.restore(link.serialize()));
        LinkSmoke journal=new LinkSmoke();
        JSONObject first=android.sync(journal);
        if(!journal.replies.toString().contains("desktop-before"))throw new AssertionError("Missing history");
        String agent=first.getString("agentId");
        JSONObject saved=MateSync.send(agent,"java-native",null,0,0);
        String task=android.submit(saved);
        if(!task.equals(android.submit(saved)))throw new AssertionError("Duplicate task");
        for(int i=0;i<40;i++){
            android.sync(journal);
            if("done".equals(journal.jobs.get(task).getString("state")))break;
            Thread.sleep(400);
        }
        if(!journal.replies.toString().contains("java-native"))throw new AssertionError("No shared response");
        String future=android.submit(MateSync.send(agent,"native-wake",null,System.currentTimeMillis()+600000,0));
        android.submit(MateSync.cancel(agent,future));
        android.sync(journal);
        if(!"cancelled".equals(journal.jobs.get(future).getString("state")))throw new AssertionError("Cancel failed");
        link.revoke();
        try{android.sync(journal);throw new AssertionError("credential still valid");}
        catch(MateSync.Failure e){if(e.status!=401)throw e;}
        System.out.println("PASS Android Java client over certificate-verified HTTPS: history, send, idempotency, task, wake, stop, revoke");
    }
}
