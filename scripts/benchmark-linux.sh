#!/usr/bin/env bash
# Compare unpacked Linux binaries on one machine. Time process launch through
# the first successful copy of a known cell, including WebKit and grid startup.
set -euo pipefail
if (( $# != 2 )); then
  echo "Usage: bash scripts/benchmark-linux.sh /path/to/before /path/to/after" >&2
  exit 2
fi
before=$(realpath "$1")
after=$(realpath "$2")
test -x "$before"
test -x "$after"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
awk 'BEGIN {
  print "Order,Description,Quantity,Active,Amount,Date,Cost,Label"
  for (i = 1; i <= 200000; i++)
    printf "R%06d,\"café, item %d%s\",%d,%s,%d,2026-12-26,%d,line%d\r\n",
      i, i, i % 100 == 0 ? "\nsecond line" : "", i % 100,
      i % 2 ? "true" : "false", i * 5, i + 100, i
}' > "$work/orders.csv"

measure() {
  # One private display, clipboard, session and profile per launch. Do not
  # include Xvfb setup or fixture generation in the measured interval.
  local app=$1
  xvfb-run -a -s "-screen 0 1366x900x24" dbus-run-session -- bash -s -- \
    "$app" "$work/orders.csv" "$(mktemp -d "$work/profile.XXXXXX")" <<'RUN'
set -euo pipefail
export HOME="$3" GDK_BACKEND=x11 XDG_RUNTIME_DIR="$3/runtime"
export XDG_DATA_HOME="$3/data" XDG_CONFIG_HOME="$3/config" XDG_CACHE_HOME="$3/cache"
mkdir -m700 "$XDG_RUNTIME_DIR"
cd "$HOME"
start=$(date +%s%3N)
"$1" "$2" > app.log 2>&1 &
pid=$!
cleanup() {
  if (( $? != 0 )); then cat app.log >&2; fi
  kill "$pid" 2>/dev/null || true
  wait "$pid" || true
}
trap cleanup EXIT
win=$(timeout 30 xdotool search --sync --limit 1 --onlyvisible --name CEESVEE)
xdotool windowfocus "$win"
for _ in {1..120}; do
  kill -0 "$pid"
  xdotool key Escape mousemove --window "$win" 114 169 click 1 key ctrl+c
  sleep 0.08
  if [[ $(timeout 1 xclip -selection clipboard -out 2>/dev/null) == R000001 ]]; then
    echo $(( $(date +%s%3N) - start ))
    exit 0
  fi
done
echo "First cell did not become available" >&2
exit 1
RUN
}

# One warm-up per binary. Alternate the order of the timed launches.
measure "$before" >/dev/null
measure "$after" >/dev/null
printf 'round\tbefore_ms\tafter_ms\n'
for round in {1..5}; do
  if (( round % 2 )); then
    a=$(measure "$before")
    b=$(measure "$after")
  else
    b=$(measure "$after")
    a=$(measure "$before")
  fi
  echo "$a" >> "$work/before"
  echo "$b" >> "$work/after"
  printf '%s\t%s\t%s\n' "$round" "$a" "$b"
done
printf 'median\t%s\t%s\n' "$(sort -n "$work/before" | sed -n 3p)" "$(sort -n "$work/after" | sed -n 3p)"
