#!/bin/sh
# Runs only on a fresh Xvfb display, never on the user's existing DISPLAY.
set -eu
HERE="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/hm-skydive-test.XXXXXX")"
D="${HM_XVFB_DISPLAY:-:247}"
: "${XVFB_BIN:=Xvfb}"
case "$D" in :[0-9][0-9]|:[0-9][0-9][0-9]) ;; *) echo 'Choose a fresh display such as :247' >&2; exit 2;; esac
test ! -e "/tmp/.X${D#:}-lock"
AUTH="$TMP/auth"; touch "$AUTH"; chmod 600 "$AUTH"
COOKIE="$(python3 -c 'import secrets; print(secrets.token_hex(16))')"
if [ "${HM_XVFB_TCP:-0}" = 1 ]; then
  # Only for an isolated development environment whose AF_UNIX sockets are
  # blocked. X11 TCP is authenticated with a random disposable cookie.
  DISPLAY="127.0.0.1$D"
  xauth -f "$AUTH" add "$DISPLAY" MIT-MAGIC-COOKIE-1 "$COOKIE"
  "$XVFB_BIN" "$D" -screen 0 "${HM_XVFB_SCREEN:-900x700x24}" -nolisten local -nolisten unix -listen tcp -auth "$AUTH" >"$TMP/xvfb.log" 2>&1 &
else
  DISPLAY="$D"
  xauth -f "$AUTH" add "$DISPLAY" MIT-MAGIC-COOKIE-1 "$COOKIE"
  "$XVFB_BIN" "$D" -screen 0 "${HM_XVFB_SCREEN:-900x700x24}" -nolisten tcp -auth "$AUTH" >"$TMP/xvfb.log" 2>&1 &
fi
XP=$!
cleanup() {
  if [ -n "${FP:-}" ]; then kill "$FP" 2>/dev/null || true; wait "$FP" 2>/dev/null || true; fi
  kill "$XP" 2>/dev/null || true; wait "$XP" 2>/dev/null || true
  rm -f "$AUTH" "$TMP/fixture-state.command" "$TMP/fixture-state.stage"
  echo "Fixture result and logs: $TMP" >&2
}
trap cleanup EXIT
export DISPLAY XAUTHORITY="$AUTH"
sleep 1
if ! kill -0 "$XP"; then cat "$TMP/xvfb.log"; exit 1; fi
"${TK_PYTHON:-/usr/bin/python3}" "$HERE/x11-fixture.py" "$TMP/fixture-state.json" >"$TMP/fixture.log" 2>&1 &
FP=$!
sleep 1
if ! kill -0 "$FP"; then cat "$TMP/fixture.log"; exit 1; fi
if [ "${HM_XVFB_NATIVE_TEST:-0}" = 1 ]; then
  "${TK_PYTHON:-/usr/bin/python3}" "$HERE/native-fault-race.py" "$HERE/../x11_driver.py" "$TMP/fixture-state.json"
else
  node "$HERE/${HM_XVFB_TEST:-x11-native.test.mjs}" "$TMP/fixture-state.json"
fi
