#!/usr/bin/env bash
# Makes real model calls on the account `claude` is logged in to (four short turns).
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
PORT=${PORT:-47950}
for c in claude jq node git; do command -v "$c" >/dev/null || { echo "missing: $c" >&2; exit 2; }; done

WORK=$(mktemp -d /tmp/pygmy-live.XXXXXX)
export PYGMY_HOME="$WORK/home"
mkdir -m 700 "$PYGMY_HOME" "$WORK/bin"
REPO="$WORK/repo"
mkdir "$REPO" && (cd "$REPO" && git init -q && printf 'hello\n' > a.txt)
REC="$WORK/rec.jsonl"
printf '#!/bin/sh\nexec env -u NODE_OPTIONS node --no-warnings --experimental-strip-types %s/packages/daemon/src/cli.ts "$@"\n' "$ROOT" > "$WORK/bin/pygmy"
chmod +x "$WORK/bin/pygmy"
export PATH="$WORK/bin:$PATH"

cleanup() {
  for f in proxy daemon; do
    [ -f "$PYGMY_HOME/$f.json" ] && kill "$(jq -r .pid "$PYGMY_HOME/$f.json")" 2>/dev/null || true
  done
  if [ -n "${KEEP:-}" ]; then echo "kept: $WORK"; else rm -rf "$WORK"; fi
}
trap cleanup EXIT

SID=""
run() {
  local out="$WORK/out.json"
  (cd "$REPO" && env -u NODE_OPTIONS PYGMY_PROXY_PORT="$PORT" PYGMY_PROXY_RECORD="$REC" \
    pygmy claude -p "$1" ${SID:+--resume "$SID"} \
    --allowedTools "Bash(pygmy:*)" "Bash(ls:*)" Read --output-format json) > "$out" 2> "$WORK/err.txt" \
    || { echo "claude failed:"; head -c 600 "$WORK/err.txt"; exit 1; }
  SID=$(jq -r .session_id "$out")
  LAST=$(jq -r .result "$out")
  printf '> %s\n< %s\n' "$1" "$(printf '%s' "$LAST" | head -c 160 | tr '\n' ' ')"
}

run "remember the codeword KITE-7. Use Bash to run: ls. Then say done"
run "what codeword did I give you? one line"
recalled=$LAST
run "reply with just: ok"
run "reply with just: ok2"

echo "--- rewritten requests"
jq -c 'select(.mode != "unchanged") | {shape, status, cr: .usage.cacheRead, cw: .usage.cacheWrite,
  sent: (.sent.messages | length), orig: (.body.messages | length), err: (.error.body.error.message // null)}' "$REC"
echo "--- proxy.log (rewrite lines omitted)"
grep -v '"event":"rewrite"' "$PYGMY_HOME/proxy.log" | cut -c1-250 || true
echo "--- status"
pygmy status "$REPO" | grep -E '^messages|^pins|cache-read|errors' || true

fail=0
bad=$(jq -s '[.[] | select(.mode != "unchanged" and .status != 200)] | length' "$REC")
[ "$bad" = 0 ] || { echo "FAIL: $bad rewritten request(s) not 200"; fail=1; }
case "$recalled" in *KITE-7*) ;; *) echo "FAIL: codeword not recalled"; fail=1 ;; esac
if grep -rlE 'sk-ant-[A-Za-z0-9_-]{20,}' "$PYGMY_HOME" "$REC" >/dev/null 2>&1; then echo "FAIL: token-shaped string in store or recording"; fail=1; fi
[ "$fail" = 0 ] && echo "PASS"
exit "$fail"
