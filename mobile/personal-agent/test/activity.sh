#!/usr/bin/env bash
# Run from the checkout root after preparing both the host and Android tools.
set -euo pipefail
: "${ANDROID_TEST_TOOLS:?directory prepared by mobile/personal-agent/prepare-tools.sh}"
: "${ROBO_TOOLS:?dedicated directory for Robolectric dependency cache}"
: "${1:?path to the desktop plugin ZIP}"
python3 mobile/personal-agent/test/prepare-robolectric.py "$ROBO_TOOLS"
out=$(mktemp -d "$ROBO_TOOLS/compiled.XXXXXXXX")
trap 'rm -rf -- "$out"' EXIT
export ROBO_CLASSES="$out"
classpath=$(printf '%s:' "$ROBO_TOOLS"/deps/*.jar)
mapfile -t sources < <(find mobile/personal-agent/src -name '*.java')
java -jar "$ANDROID_TEST_TOOLS/ecj.jar" -proc:none -1.8 -nowarn -encoding UTF-8 \
  -d "$out" -cp "${classpath}$ANDROID_TEST_TOOLS/android.jar" "${sources[@]}" \
  mobile/personal-agent/test/CompanionTest.java
node scripts/personal-agent/activity.mjs "$1"
