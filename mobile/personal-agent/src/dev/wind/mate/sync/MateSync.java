package dev.wind.mate.sync;

import java.io.*;
import java.net.*;
import java.util.UUID;
import javax.net.ssl.*;
import java.security.MessageDigest;
import java.security.cert.X509Certificate;
import java.security.cert.CertificateException;
import org.json.*;

/**
 * Android API 23+, no Android UI or framework dependencies. Execute off the UI thread.
 * The existing Mate app supplies a Transport backed by its paired, pinned HTTPS client.
 * This class never requests the original application's token or opens its database.
 */
public final class MateSync {
    public static final String BASE = "/api/v1/personal-agent";
    public interface Transport {
        JSONObject request(String relativePath, JSONObject post) throws Exception;
    }
    public interface Journal {
        long cursor();
        // Commit event rows and the cursor atomically. Deduplicate on (agentId, seq).
        void apply(JSONObject page) throws Exception;
    }
    public static final class Failure extends IOException {
        private static final long serialVersionUID=1L;
        public final int status;
        public Failure(int status, String message){super(message);this.status=status;}
    }
    private final Transport transport;
    public MateSync(Transport transport){this.transport=transport;}
    public JSONObject sync(Journal journal) throws Exception {
        JSONObject page;
        do {
            long after=journal.cursor();
            page=transport.request(BASE+"/sync?after="+after,null);
            if(page.getInt("protocol")!=1)throw new IOException("请升级同步组件");
            JSONArray events=page.getJSONArray("events");
            long seq=after;
            for(int i=0;i<events.length();i++){
                long current=events.getJSONObject(i).getLong("seq");
                if(current<=seq)throw new IOException("同步记录顺序错误");
                seq=current;
            }
            if(seq!=page.getLong("cursor") || (page.getBoolean("more") && seq<=after))
                throw new IOException("同步游标无效");
            journal.apply(page);
            if(journal.cursor()!=seq)throw new IOException("同步记录未保存");
        }while(page.getBoolean("more"));
        return page;
    }
    // Persist the exact command before submission. On reconnect reuse this id.
    private static JSONObject command(String agentId,String op)throws JSONException{
        return new JSONObject().put("op",op).put("id",UUID.randomUUID().toString()).put("agentId",agentId);
    }
    public static JSONObject send(String agentId,String text,String sessionId,long due,long repeat)throws JSONException {
        JSONObject cmd=command(agentId,"send").put("text",text).put("repeat",repeat);
        if(sessionId!=null)cmd.put("sessionId",sessionId);
        if(due>0)cmd.put("due",due);
        return cmd;
    }
    public static JSONObject cancel(String agentId,String taskId)throws JSONException{
        return command(agentId,"cancel").put("taskId",taskId);
    }
    public String submit(JSONObject savedCommand)throws Exception{
        return transport.request(BASE+"/commands",savedCommand).getString("taskId");
    }

    // Intended for a locally approved native paired client only. Backfill does not run tasks.
    public JSONObject backfill(String agentId,String source,JSONArray records)throws Exception{
        return transport.request(BASE+"/history",new JSONObject().put("agentId",agentId)
            .put("source",source).put("records",records));
    }

    // Separate companion transport. Uses only a revocable agent link and exact leaf
    // pin plus platform hostname verification. No redirects, cleartext, userinfo or token in URLs.
    public static final class Link implements Transport {
        public final String origin;
        private final String secret;
        private final String pin;
        private final SSLSocketFactory sockets;
        private Link(String origin,String secret,String pin)throws Exception{
            if(!pin.matches("[a-f0-9]{64}"))throw new IOException("缺少证书指纹");
            this.origin=origin;this.secret=secret;this.pin=pin;
            byte[] digest=new byte[32];
            for(int i=0;i<32;i++)digest[i]=(byte)Integer.parseInt(pin.substring(i*2,i*2+2),16);
            X509TrustManager verifier=new X509TrustManager(){
                public X509Certificate[] getAcceptedIssuers(){return new X509Certificate[0];}
                public void checkClientTrusted(X509Certificate[] chain,String type)throws CertificateException{
                    throw new CertificateException("client certificate not supported");
                }
                public void checkServerTrusted(X509Certificate[] chain,String type)throws CertificateException{
                    if(chain==null||chain.length==0)throw new CertificateException("missing certificate");
                    X509Certificate cert=chain[0];
                    cert.checkValidity();
                    try{
                        byte[] actual=MessageDigest.getInstance("SHA-256").digest(cert.getEncoded());
                        if(!MessageDigest.isEqual(actual,digest))throw new CertificateException("certificate changed");
                    }catch(java.security.NoSuchAlgorithmException e){throw new CertificateException(e);}
                }
            };
            SSLContext context=SSLContext.getInstance("TLS");
            context.init(null,new TrustManager[]{verifier},null);
            this.sockets=context.getSocketFactory();
        }
        private static String origin(URI u) throws IOException {
            if(!"https".equals(u.getScheme()) || u.getHost()==null || u.getRawUserInfo()!=null || u.getRawQuery()!=null)
                throw new IOException("只接受可信 HTTPS 配对链接");
            return "https://"+u.getRawAuthority();
        }
        public static String[] preview(String invite)throws Exception{
            URI uri=new URI(invite.trim());
            String base=origin(uri);
            if(!(BASE+"/phone").equals(uri.getRawPath())||uri.getRawFragment()==null||
                    !uri.getRawFragment().matches("[a-zA-Z0-9_-]{43}[.][a-f0-9]{64}"))
                throw new IOException("请粘贴电脑上生成的完整一次性链接");
            return new String[]{base,uri.getRawFragment().substring(44)};
        }
        public static Link pair(String invite)throws Exception{
            String[] target=preview(invite);
            String code=new URI(invite.trim()).getRawFragment().substring(0,43);
            JSONObject response=new Link(target[0],null,target[1]).request(BASE+"/link",new JSONObject()
                .put("client","android").put("code",code));
            return new Link(target[0],response.getString("linkToken"),target[1]);
        }
        public String serialize()throws JSONException{
            return new JSONObject().put("origin",origin).put("token",secret).put("pin",pin).toString();
        }
        public static Link restore(String encoded)throws Exception{
            JSONObject j=new JSONObject(encoded);
            return new Link(origin(new URI(j.getString("origin"))),j.getString("token"),j.getString("pin"));
        }
        public void revoke()throws Exception{request(BASE+"/logout",new JSONObject());}
        @Override public JSONObject request(String path, JSONObject post)throws Exception {
            if(!path.matches(BASE+"/(link|commands|logout|sync\\?after=[0-9]+)"))throw new IOException("路径无效");
            URL url=new URI(origin+BASE+"/web"+path.substring(BASE.length())).toURL();
            HttpsURLConnection c=(HttpsURLConnection)url.openConnection();
            c.setSSLSocketFactory(sockets);
            c.setInstanceFollowRedirects(false);
            c.setUseCaches(false);
            c.setConnectTimeout(7000);
            c.setReadTimeout(15000);
            try{
                if(secret!=null)c.setRequestProperty("X-Mate-Link",secret);
                if(post!=null){
                    c.setRequestMethod("POST");
                    c.setRequestProperty("Content-Type","application/json");
                    c.setDoOutput(true);
                    byte[] bytes=post.toString().getBytes("UTF-8");
                    c.setFixedLengthStreamingMode(bytes.length);
                    try(OutputStream stream=c.getOutputStream()){stream.write(bytes);}
                }
                int status=c.getResponseCode();
                if(status>=300 && status<400)throw new Failure(status,"禁止跳转");
                try(InputStream in=status>=400?c.getErrorStream():c.getInputStream()){
                    if(in==null)throw new Failure(status,"服务暂不可用");
                    ByteArrayOutputStream out=new ByteArrayOutputStream();
                    byte[] buf=new byte[8192];
                    for(int n;(n=in.read(buf))!=-1;){
                        if(n+out.size()>8*1024*1024)throw new IOException("响应过大");
                        out.write(buf,0,n);
                    }
                    JSONObject reply=new JSONObject(out.toString("UTF-8"));
                    if(status>=400)throw new Failure(status,reply.optString("error","连接失败"));
                    return reply;
                }
            }finally{c.disconnect();}
        }
    }
}
