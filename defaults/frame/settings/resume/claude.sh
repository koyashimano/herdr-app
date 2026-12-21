#!/bin/bash
# Installed by Herdr (Settings > Agents). Herdr replaces this file on update and deletes it on remove.
# Reports `claude --resume <session_id>` to herdr-core (hc) over OSC 7577, so the conversation
# resumes after a restart. Registered on SessionStart, UserPromptSubmit and Stop. Before the first
# prompt it reports `claude`. Prints nothing to stdout and always exits 0.
# Launch options (--add-dir and so on) are not carried over: ps can't split arguments reliably.

exec 2>/dev/null

b64() { printf '%s' "$1" | base64 | tr -d '\n'; }

sha256() {
  if command -v shasum >/dev/null; then shasum -a 256; else sha256sum; fi | cut -d' ' -f1
}

# The working directory of a process: /proc on Linux, lsof elsewhere.
proc_cwd() {
  if [ -d "/proc/$1" ]; then
    readlink "/proc/$1/cwd"
  else
    lsof -a -p "$1" -d cwd -Fn | sed -n 's/^n//p' | head -n 1
  fi
}

# frame <pid> <time> <cwd> <argv...>: prints a signed OSC 7577 frame
frame() {
  local pid=$1 time=$2 cwd=$3 args="" a body mac
  shift 3
  for a in "$@"; do args="${args:+$args,}$(b64 "$a")"; done
  body="pid=$pid:time=$time:argv=$args:cwd=$(b64 "$cwd")"
  mac=$(printf '%s:%s' "$body" "$OSC7577_TOKEN" | sha256)
  printf '\033]7577;%s:mac=%s\033\\' "$body" "$mac"
}

main() {
  local input event agent sid transcript input_cwd
  input=$(cat)
  [ -n "$HC_TERMINAL_ID" ] && [ -n "$OSC7577_TOKEN" ] || return
  { read -r event; read -r agent; read -r sid; read -r transcript; read -r input_cwd; } < <(
    jq -r '.hook_event_name // "", .agent_id // "", .session_id // "",
      .transcript_path // "", .cwd // "" | gsub("[\n\r]"; " ")' <<<"$input")
  [ -z "$agent" ] || return
  case "$event" in SessionStart | UserPromptSubmit | Stop) ;; *) return ;; esac
  [[ "$sid" =~ ^[A-Za-z0-9_-]+$ ]] || return

  # Find the long-lived claude process among the ancestors
  local pid=$PPID owner="" i line ppid comm
  for ((i = 0; i < 20 && pid > 1; i++)); do
    line=$(ps -o ppid=,comm= -p "$pid") || return
    read -r ppid comm <<<"$line"
    if [ "${comm##*/}" = claude ]; then owner=$pid; break; fi
    pid=$ppid
  done
  [ -n "$owner" ] || return
  case " $(ps -o args= -p "$owner") " in *" -p "* | *" --print "*) return ;; esac

  # Hooks have no controlling terminal: write to claude's
  local tty
  tty=$(ps -o tty= -p "$owner" | tr -d '[:space:]')
  case "$tty" in "" | "?" | "??") return ;; esac

  local cwd
  cwd=$(proc_cwd "$owner")
  [[ "$cwd" == /* ]] || cwd=$input_cwd
  [[ "$cwd" == /* && "$cwd" != *[[:cntrl:]]* ]] || return

  local argv=(claude --resume "$sid")
  # A transcript with only local slash commands has no conversation, and --resume would fail
  [ -n "$transcript" ] && grep -q '"type":"user"' "$transcript" || argv=(claude)

  # Write into Claude's screen less often: don't resend the same report for 10 minutes
  local state_dir="${TMPDIR:-/tmp}/herdr-resume-$UID" key last now
  key="$HC_TERMINAL_ID $owner $cwd ${argv[*]}"
  now=$(date +%s)
  mkdir -p "$state_dir" && { read -r last <"$state_dir/$owner.time"; } 2>/dev/null
  if [ "$(cat "$state_dir/$owner.key" 2>/dev/null)" = "$key" ] && [ $((now - ${last:-0})) -lt 600 ]; then
    return
  fi

  local out
  out=$(frame "$owner" "$now" "$cwd" "${argv[@]}")
  [ "${#out}" -le 8192 ] || return
  [ -w "/dev/$tty" ] && printf '%s' "$out" >"/dev/$tty" || return
  printf '%s\n' "$key" >"$state_dir/$owner.key"
  printf '%s\n' "$now" >"$state_dir/$owner.time"
}

main >/dev/null
exit 0
