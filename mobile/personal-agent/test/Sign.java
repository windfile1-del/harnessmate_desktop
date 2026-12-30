import com.android.apksig.ApkSigner;
import com.android.apksig.ApkVerifier;
import java.io.*;
import java.nio.file.*;
import java.security.*;
import java.security.cert.*;
import java.util.Collections;

public class Sign {
    public static void main(String[] args)throws Exception{
        KeyStore store=KeyStore.getInstance("PKCS12");
        char[] password=new String(Files.readAllBytes(Paths.get(args[1])),"UTF-8").trim().toCharArray();
        try(InputStream in=new FileInputStream(args[0])){store.load(in,password);}
        PrivateKey key=(PrivateKey)store.getKey("companion",password);
        X509Certificate cert=(X509Certificate)store.getCertificate("companion");
        ApkSigner.SignerConfig signer=new ApkSigner.SignerConfig.Builder("companion",key,Collections.singletonList(cert)).build();
        File apk=new File(args[3]);
        new ApkSigner.Builder(Collections.singletonList(signer))
            .setInputApk(new File(args[2])).setOutputApk(apk).setMinSdkVersion(23)
            .setV1SigningEnabled(true).setV2SigningEnabled(true).setV3SigningEnabled(true).build().sign();
        ApkVerifier.Result result=new ApkVerifier.Builder(apk).build().verify();
        if(!result.isVerified())throw new IllegalStateException(result.getErrors().toString());
        System.out.println("Verified APK signatures v1="+result.isVerifiedUsingV1Scheme()+
            " v2="+result.isVerifiedUsingV2Scheme()+" v3="+result.isVerifiedUsingV3Scheme());
        System.out.println("Signing certificate SHA-256 "+java.util.HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(cert.getEncoded())));
    }
}
