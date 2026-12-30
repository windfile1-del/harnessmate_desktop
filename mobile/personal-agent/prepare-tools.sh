#!/usr/bin/env bash
# Linux x86_64. Downloads into the caller's dedicated build directory only.
set -euo pipefail
mkdir -p "$ANDROID_TEST_TOOLS"
cd "$ANDROID_TEST_TOOLS"
base=https://dl.google.com/dl/android/maven2/com/android/tools
central=https://repo.maven.apache.org/maven2
download_checked(){
  if [ ! -s "$2" ]; then
    curl --retry 2 -fsSL --max-time 180 "$1" -o "$2.part"
    mv "$2.part" "$2"
  fi
  echo "$3  $2" | sha256sum -c -
}
download_checked "$central/org/eclipse/jdt/ecj/3.40.0/ecj-3.40.0.jar" ecj.jar 05cc22a24e7982970f63a405fc6c820bc80b806f27f3c5a6236fc475f8f7152b
download_checked "$central/com/vaadin/external/google/android-json/0.0.20131108.vaadin1/android-json-0.0.20131108.vaadin1.jar" android-json.jar dfb7bae2f404cfe0b72b4d23944698cb716b7665171812a0a4d0f5926c0fac79
download_checked "$base/build/aapt2/8.7.3-12006047/aapt2-8.7.3-12006047-linux.jar" aapt.jar 028916a040b58f34c9c89984e1bc48f8da6581662014f2b66391860def8b9c36
download_checked "$base/r8/8.7.18/r8-8.7.18.jar" r8.jar 58366f77067207c39a17d469de7b05701d2877212a9c55201bcb0af43e59e903
download_checked "$base/build/apksig/8.7.3/apksig-8.7.3.jar" apksig.jar c070ed1394629d74641aa0906f60b2ffa1ee77e6366a1f93437f59717b1aeb89
download_checked https://dl.google.com/android/repository/platform-35_r02.zip android.zip 0988cacad01b38a18a47bac14a0695f246bc76c1b06c0eeb8eb0dc825ab0c8e0
unzip -o aapt.jar aapt2
chmod u+x aapt2
unzip -oj android.zip '*/android.jar'
