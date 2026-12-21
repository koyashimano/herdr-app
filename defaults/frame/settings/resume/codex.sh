#!/bin/bash
# Installed by Herdr (Settings > Agents). Herdr replaces this file on update and deletes it on remove.
# Reports how to resume Codex to herdr-core (hc) over OSC 7577, so the conversation resumes after a
# restart. Registered on SessionStart, UserPromptSubmit and Stop. With a conversation it reports
# `bash <this script> --exec <session_id>`, before one `codex --no-daemon`.
# As a hook it prints nothing to stdout and always exits 0.
# Started with --exec <session_id>, it reports the same command with its own pid, then execs
# `codex resume --no-daemon <session_id>`. exec keeps the pid, so the report stays even though
# Codex runs no hook after a resume until the first prompt.
# Launch options (-m and so on) are not carried over: ps can't split arguments reliably. --no-daemon
# is always added: with the shared app-server daemon, hooks run outside the terminal and can't report.

SID_RE='^[A-Za-z0-9_-]+$'
STATE_DIR="${TMPDIR:-/tmp}/herdr-resume-$UID"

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

# The resume wrapper. It runs in the foreground of the terminal, so it reports on stdout
wrapper() {
  local sid=$1 self=$0 out
  [[ "$sid" =~ $SID_RE ]] || exec codex --no-daemon
  if [ -n "$HC_TERMINAL_ID" ] && [ -n "$OSC7577_TOKEN" ] && [[ "$self" == /* ]] &&
    [[ "$PWD" == /* && "$PWD" != *[[:cntrl:]]* ]]; then
    out=$(frame "$$" "$(date +%s)" "$PWD" bash "$self" --exec "$sid" 2>/dev/null)
    [ "${#out}" -le 8192 ] && printf '%s' "$out"
  fi
  # Don't let an old duplicate record for the same pid hold back the hook's reports
  rm -f "$STATE_DIR/codex-$$.key" "$STATE_DIR/codex-$$.time" 2>/dev/null
  exec codex resume --no-daemon "$sid"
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
  [[ "$sid" =~ $SID_RE ]] || return
  local self=${BASH_SOURCE[0]}
  [[ "$self" == /* ]] || return

  # Find the long-lived codex process among the ancestors. With the daemon it's outside the terminal
  local pid=$PPID owner="" i line ppid comm
  for ((i = 0; i < 20 && pid > 1; i++)); do
    line=$(ps -o ppid=,comm= -p "$pid") || return
    read -r ppid comm <<<"$line"
    if [ "${comm##*/}" = codex ]; then owner=$pid; break; fi
    pid=$ppid
  done
  [ -n "$owner" ] || return
  # Only the interactive TUI (codex, codex resume, codex fork), not subcommands such as mcp-server
  local words
  read -r -a words <<<"$(ps -o args= -p "$owner")"
  case "${words[1]}" in "" | -* | resume | fork) ;; *) return ;; esac

  # Hooks have no controlling terminal: write to codex's
  local tty
  tty=$(ps -o tty= -p "$owner" | tr -d '[:space:]')
  case "$tty" in "" | "?" | "??") return ;; esac

  # Started with -C, the process cwd differs from the session's: prefer the hook input's cwd
  local cwd=$input_cwd
  [[ "$cwd" == /* ]] || cwd=$(proc_cwd "$owner")
  [[ "$cwd" == /* && "$cwd" != *[[:cntrl:]]* ]] || return

  if [ -n "$transcript" ] && [ -f "$transcript" ]; then
    case "$(head -n 1 "$transcript" | jq -r '.payload.source // "" | tostring')" in exec) return ;; esac
  fi
  # The transcript is written at the first prompt; a session can't resume before a user message is in it.
  # UserPromptSubmit runs just before the message is written: count it as a conversation too, so the
  # report doesn't wait for the first turn to end
  local argv=(bash "$self" --exec "$sid")
  if [ "$event" != UserPromptSubmit ] &&
    ! { [ -n "$transcript" ] && grep -q -e '"type":"UserMessage"' -e '"type":"user_message"' "$transcript"; }; then
    argv=(codex --no-daemon)
  fi

  # Write into Codex's screen less often: don't resend the same report for 10 minutes
  local key last now
  key="$HC_TERMINAL_ID $owner $cwd ${argv[*]}"
  now=$(date +%s)
  mkdir -p "$STATE_DIR" && { read -r last <"$STATE_DIR/codex-$owner.time"; } 2>/dev/null
  if [ "$(cat "$STATE_DIR/codex-$owner.key" 2>/dev/null)" = "$key" ] && [ $((now - ${last:-0})) -lt 600 ]; then
    return
  fi

  local out
  out=$(frame "$owner" "$now" "$cwd" "${argv[@]}")
  [ "${#out}" -le 8192 ] || return
  [ -w "/dev/$tty" ] && printf '%s' "$out" >"/dev/$tty" || return
  printf '%s\n' "$key" >"$STATE_DIR/codex-$owner.key"
  printf '%s\n' "$now" >"$STATE_DIR/codex-$owner.time"
}

if [ "$1" = --exec ]; then
  wrapper "$2"
fi
exec 2>/dev/null
main >/dev/null
exit 0
