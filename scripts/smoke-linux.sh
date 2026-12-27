#!/usr/bin/env bash
# Test the real GTK/WebKit window on a private display, session bus and profile.
set -euo pipefail
app=$(realpath "${1:-src-tauri/target/debug/ceesvee}")
test -x "$app"

xvfb-run -a -s "-screen 0 1366x900x24" dbus-run-session -- bash -s -- "$app" <<'TEST'
set -euo pipefail
tmp=$(mktemp -d)
export HOME="$tmp" XDG_RUNTIME_DIR="$tmp/runtime" GDK_BACKEND=x11
export XDG_DATA_HOME="$tmp/data" XDG_CONFIG_HOME="$tmp/config" XDG_CACHE_HOME="$tmp/cache"
mkdir -m700 "$XDG_RUNTIME_DIR"
cd "$tmp"
file="Example table.tsv"
printf 'City\tPeople\nPortland\t123\nSeoul\t500\n' > original
printf 'City\tPeople\nDallas\t123\nSeoul\t500\n' > typed
printf 'City\tPeople\nAustin\t654\nBeijing\t456\n' > changed
printf 'City\tPeople\nPortland\t123\nSeoul\t123\n' > filled
printf 'City\tPeople\n\t\n\t\n' > cleared
cp original "$file"
"$1" "$file" > app.log 2>&1 &
pid=$!
cleanup() {
  if (( $? != 0 )); then cat app.log >&2; fi
  kill "$pid" 2>/dev/null || true
  wait "$pid" || true
  rm -rf -- "$tmp"
}
trap cleanup EXIT
win=$(timeout 30 xdotool search --sync --limit 1 --onlyvisible --name CEESVEE)
xdotool windowfocus "$win"

# Reaching this cell proves the page mounted, the launch argument arrived
# and the grid fetched its first row. GTK can map a window before any of that.
verify_cell() {
  for attempt in {1..60}; do
    kill -0 "$pid"
    xdotool key Escape sleep 0.15 mousemove --window "$win" 114 169 click 1 sleep 0.15 key ctrl+c
    sleep 0.6
    if [[ $(timeout 2 xclip -selection clipboard -out 2>/dev/null) == "$1" ]]; then return; fi
  done
  echo "Could not copy the expected first cell ($1)" >&2
  return 1
}

verify_save() {
  for attempt in {1..20}; do
    sleep 0.5
    if cmp -s "$1" "$file"; then return; fi
    if (( attempt % 4 == 1 )); then xdotool key ctrl+s; fi
  done
  diff -u "$1" "$file"
}
verify_cell Portland
# The next click on the selected cell opens Glide's inline editor. Save
# while the cursor is still in it, then verify a single undo restores disk.
xdotool click 1
sleep 0.6
xdotool key ctrl+a
xdotool type --delay 40 Dallas
verify_save typed
xdotool key ctrl+z
verify_save original
verify_cell Portland
printf 'Austin\t654\nBeijing\t456' | xclip -selection clipboard -in
sleep 0.3
xdotool key ctrl+v
verify_save changed
xdotool key ctrl+z
verify_save original

# Both operations must clear the entire selection in a single undo step.
verify_cell Portland
xdotool key shift+Right key shift+Down
for key in ctrl+x Delete; do
  xdotool key "$key"
  verify_save cleared
  if [[ $key == ctrl+x ]]; then
    printf 'Portland\t123\nSeoul\t500' > expected
    timeout 3 xclip -selection clipboard -out | cmp expected -
  fi
  xdotool key ctrl+z
  verify_save original
done

# Drag the bottom-right handle of B1 over B2. Save immediately to check that
# the native fill is tracked before the clipboard or another edit can run.
xdotool key Escape mousemove --window "$win" 272 168 click 1
sleep 0.4
xdotool mousemove --window "$win" 350 184 sleep 0.2 mousedown 1 sleep 0.15
xdotool mousemove --window "$win" 344 193 sleep 0.15 mousemove --window "$win" 336 202 sleep 0.25
xdotool mouseup 1 key ctrl+s
for attempt in {1..20}; do
  if cmp -s filled "$file"; then break; fi
  sleep 0.5
done
diff -u filled "$file"
xdotool key ctrl+z
verify_save original

# A second launch must resolve relative paths from its own working directory.
printf 'City,People\nWrong,0\n' > next.csv
mkdir other
printf 'City,People\nCorrect,1\n' > other/next.csv
(cd other && timeout 20 "$1" next.csv) >> app.log 2>&1
verify_cell Correct

# Reopen the file from its original path, then save edits in both tabs from
# the multiline editor. A plain Ctrl+S retry would hide a broken Save All.
xdotool key ctrl+w
verify_cell Portland
xdotool key ctrl+shift+t
verify_cell Correct
edit_selected() {
  # Escape clears the grid selection. Keep the verified cell selected for F2.
  xdotool key F2
  sleep 0.6
  # Confirm that Select All reaches the text editor rather than the whole grid.
  printf 'waiting for editor' | xclip -selection clipboard -in
  xdotool key ctrl+a key ctrl+c
  sleep 0.3
  printf '%s' "$1" | cmp - <(timeout 3 xclip -selection clipboard -out)
  xdotool type --delay 40 "$2"
  xdotool key "$3"
  sleep 0.6
}
edit_selected Correct London ctrl+Return
verify_cell London
xdotool key ctrl+Tab
verify_cell Portland
edit_selected Portland Tokyo ctrl+alt+s
printf 'City\tPeople\nTokyo\t123\nSeoul\t500\n' > first-saved
printf 'City,People\nLondon,1\n' > second-saved
for attempt in {1..20}; do
  if cmp -s first-saved "$file" && cmp -s second-saved other/next.csv; then break; fi
  sleep 0.5
done
diff -u first-saved "$file"
diff -u second-saved other/next.csv
printf 'City,People\nWrong,0\n' | cmp - next.csv
echo 'Linux startup, file forwarding, inline edit, copy, paste, cut, delete, drag-fill, save, undo, reopen and Save All passed'
TEST
