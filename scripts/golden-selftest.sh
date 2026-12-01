#!/usr/bin/env bash
# Proves the golden harness cannot give a false pass: it must PASS against the correct local app and FAIL (naming the right case)
# against deliberately corrupted variants. Local only; nothing leaves this machine. Usage: npm run golden:selftest
set -u
cd "$(dirname "$0")/.."
PORT=${PORT:-4010}; OUT=$(mktemp -d); STATUS=0
run() { # mode expect-exit expect-case-fail
  MOCK_BREAK="$1" PORT=$PORT npx vite-node scripts/local-api.ts >"$OUT/server.log" 2>&1 & SP=$!
  for i in $(seq 1 60); do curl -sf "http://localhost:$PORT/api/version" >/dev/null 2>&1 && break; sleep 0.5; done
  BASE="http://localhost:$PORT" GOLDEN_TIME_SCALE=0.08 node scripts/golden.mjs --out "$OUT" >"$OUT/$1.log" 2>&1; CODE=$?
  kill $SP 2>/dev/null; wait $SP 2>/dev/null
  if [ "$2" = "0" ]; then
    [ $CODE -eq 0 ] && echo "ok   [${1:-correct}] harness passes against a correct app" || { echo "FAIL [${1:-correct}] expected pass, exit $CODE"; tail -30 "$OUT/$1.log"; STATUS=1; }
  else
    if [ $CODE -ne 0 ] && grep -q "✘ FAIL  $3" "$OUT/$1.log"; then echo "ok   [$1] harness fails case $3 as it should"; else echo "FAIL [$1] expected $3 to fail (exit $CODE)"; tail -15 "$OUT/$1.log"; STATUS=1; fi
  fi
}
run ""               0
run vip              1 L1
run format           1 L1
run extra-reminder   1 L8
run optout-mail      1 L7
run accept-invalid   1 V1
run late-accepted    1 L9
run gemini-down      1 N1
exit $STATUS
