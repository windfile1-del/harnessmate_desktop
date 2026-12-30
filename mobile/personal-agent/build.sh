#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
: "${ANDROID_TEST_TOOLS:?directory with Android SDK tools}"
: "${COMPANION_KEYS:?private folder for this testing key}"
: "${APK_PATH:?destination apk}"
T=$ANDROID_TEST_TOOLS
out=$(mktemp -d "${TMPDIR:-/tmp}/mate-build.XXXXXXXX")
umask 077
mkdir -p "$COMPANION_KEYS" "$out/classes" "$out/signer" "$out/dex"
pass="$COMPANION_KEYS/companion.pass"
keystore="$COMPANION_KEYS/companion.p12"
if [[ ! -f "$keystore" ]]; then
  openssl rand -hex 24 > "$pass"
  keytool -genkeypair -keystore "$keystore" -storetype PKCS12 -alias companion -keyalg RSA -keysize 3072 -validity 8250 \
    -storepass:file "$pass" -keypass:file "$pass" -dname "CN=Mate Companion Local Test"
fi
"$T/aapt2" compile --dir res -o "$out/resources.zip"
"$T/aapt2" link -o "$out/app.apk" -I "$T/android.jar" --manifest AndroidManifest.xml "$out/resources.zip"
java -jar "$T/ecj.jar" -1.8 -proc:none -encoding UTF-8 -cp "$T/android.jar" -d "$out/classes" $(find src -name '*.java')
java -cp "$T/r8.jar" com.android.tools.r8.D8 --min-api 23 --lib "$T/android.jar" --output "$out/dex" $(find "$out/classes" -name '*.class')
python3 - "$out" <<'PY'
import sys,zipfile
out=sys.argv[1]
with zipfile.ZipFile(out+'/app.apk','a') as z: z.write(out+'/dex/classes.dex','classes.dex',compress_type=zipfile.ZIP_DEFLATED)
PY
java -jar "$T/ecj.jar" -17 -proc:none -cp "$T/apksig.jar" -d "$out/signer" test/Sign.java
java -cp "$T/apksig.jar:$out/signer" Sign "$keystore" "$pass" "$out/app.apk" "$APK_PATH"
"$T/aapt2" dump badging "$APK_PATH" | sed -n "1,18p"
sha256sum "$APK_PATH"
