package dev.wind.mate.companion;

import android.content.Context;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import dev.wind.mate.sync.MateSync;
import java.security.KeyStore;
import java.util.*;
import javax.crypto.*;
import javax.crypto.spec.GCMParameterSpec;
import org.json.*;

final class Cache extends SQLiteOpenHelper implements MateSync.Journal {
    private static final String ALIAS="mate.companion.link.v1";
    private final SharedPreferences prefs;

    Cache(Context context){
        super(context,"companion-v1.db",null,1);
        prefs=context.getSharedPreferences("mate",Context.MODE_PRIVATE);
    }
    public void onCreate(SQLiteDatabase db){
        db.execSQL("CREATE TABLE events(seq INTEGER PRIMARY KEY,record TEXT)");
        db.execSQL("CREATE TABLE state(key TEXT PRIMARY KEY,value TEXT)");
        db.execSQL("CREATE TABLE pending(id TEXT PRIMARY KEY,command TEXT)");
        db.execSQL("CREATE TABLE tasks(id TEXT PRIMARY KEY,seq INTEGER,record TEXT)");
    }
    public void onUpgrade(SQLiteDatabase db,int oldVersion,int newVersion){
        throw new IllegalStateException("不支持的数据版本");
    }
    private SecretKey key()throws Exception{
        KeyStore store=KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        if(store.containsAlias(ALIAS))return (SecretKey)store.getKey(ALIAS,null);
        KeyGenerator gen=KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES,"AndroidKeyStore");
        gen.init(new KeyGenParameterSpec.Builder(ALIAS,KeyProperties.PURPOSE_ENCRYPT|KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
        return gen.generateKey();
    }
    void saveLink(MateSync.Link link)throws Exception{
        Cipher c=Cipher.getInstance("AES/GCM/NoPadding");
        c.init(Cipher.ENCRYPT_MODE,key());
        byte[] body=c.doFinal(link.serialize().getBytes("UTF-8"));
        if(!prefs.edit().putString("iv",Base64.encodeToString(c.getIV(),Base64.NO_WRAP))
            .putString("body",Base64.encodeToString(body,Base64.NO_WRAP)).commit())throw new java.io.IOException("无法保存连接");
    }
    MateSync.Link readLink()throws Exception{
        if(!prefs.contains("body"))return null;
        Cipher c=Cipher.getInstance("AES/GCM/NoPadding");
        byte[] iv=Base64.decode(prefs.getString("iv",""),Base64.NO_WRAP);
        c.init(Cipher.DECRYPT_MODE,key(),new GCMParameterSpec(128,iv));
        byte[] body=Base64.decode(prefs.getString("body",""),Base64.NO_WRAP);
        return MateSync.Link.restore(new String(c.doFinal(body),"UTF-8"));
    }
    void clear(){
        prefs.edit().clear().commit();
        SQLiteDatabase db=getWritableDatabase();
        db.beginTransaction();
        try{
            for(String table:new String[]{"events","state","pending","tasks"})db.delete(table,null,null);
            db.setTransactionSuccessful();
        }finally{db.endTransaction();}
    }
    private String get(String key,String fallback){
        try(Cursor c=getReadableDatabase().rawQuery("SELECT value FROM state WHERE key=?",new String[]{key})){
            return c.moveToFirst()?c.getString(0):fallback;
        }
    }
    public long cursor(){return Long.parseLong(get("cursor","0"));}
    String agent(){return get("agentId","");}
    JSONArray targets()throws JSONException{return new JSONArray(get("targets","[]"));}
    boolean paused(){return "true".equals(get("paused","false"));}
    public void apply(JSONObject page)throws Exception{
        if(!agent().isEmpty()&&!agent().equals(page.getString("agentId")))throw new MateSync.Failure(401,"桌面身份已变化");
        SQLiteDatabase db=getWritableDatabase();
        db.beginTransaction();
        try{
            JSONArray events=page.getJSONArray("events");
            for(int i=0;i<events.length();i++){
                JSONObject event=events.getJSONObject(i);
                long seq=event.getLong("seq");
                if(event.has("task")){
                    JSONObject task=event.getJSONObject("task");
                    db.execSQL("INSERT OR REPLACE INTO tasks VALUES(?,?,?)",new Object[]{task.getString("id"),seq,task.toString()});
                }else if("message".equals(event.optString("kind"))){
                    db.execSQL("INSERT OR IGNORE INTO events VALUES(?,?)",new Object[]{seq,event.toString()});
                }
            }
            for(String key:new String[]{"agentId","cursor","targets","paused"})
                db.execSQL("INSERT OR REPLACE INTO state VALUES(?,?)",new Object[]{key,page.getString(key)});
            db.setTransactionSuccessful();
        }finally{db.endTransaction();}
    }
    void enqueue(JSONObject cmd)throws Exception{
        getWritableDatabase().execSQL("INSERT INTO pending VALUES(?,?)",new Object[]{cmd.getString("id"),cmd.toString()});
    }
    void ack(JSONObject cmd)throws JSONException{
        getWritableDatabase().delete("pending","id=?",new String[]{cmd.getString("id")});
    }
    List<JSONObject> records(String sql)throws JSONException{
        List<JSONObject> out=new ArrayList<>();
        try(Cursor c=getReadableDatabase().rawQuery(sql,null)){
            while(c.moveToNext())out.add(new JSONObject(c.getString(0)));
        }
        return out;
    }
    List<JSONObject> pending()throws JSONException{return records("SELECT command FROM pending ORDER BY rowid");}
    List<JSONObject> history(boolean tasks,int limit)throws JSONException{
        return records("SELECT record FROM "+(tasks?"tasks":"events")+" ORDER BY seq DESC LIMIT "+limit);
    }
}
