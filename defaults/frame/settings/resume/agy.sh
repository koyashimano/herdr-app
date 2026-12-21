#!/bin/bash
# Installed by Herdr (Settings > Agents). Herdr replaces this file on update and deletes it on remove.
# Reports how to resume Antigravity CLI (agy) to herdr-core (hc) over OSC 7577, so the conversation
# resumes after a restart. Registered in ~/.gemini/config/hooks.json on PreInvocation and Stop.
# It reports `bash <this script> --exec <conversationId>`.
# agy reads a hook's stdout as JSON, so as a hook it prints only `{}` and always exits 0.
# agy runs no hook before the first prompt, which creates the conversation: when a hook runs, the
# conversation exists.
# Started with --exec <conversationId>, it reports the same command with its own pid, then execs
# `agy --no-server --conversation <id>`. exec keeps the pid, so the report stays even though agy
# runs no hook after a resume until a prompt is sent.
# Launch options (--model and so on) are not carried over: ps can't split arguments reliably.
# --no-server is always added: when `/config` sets Shared Server to attach or auto-start, hooks run
# in the shared server outside the terminal and can't report.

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
  [[ "$sid" =~ $SID_RE ]] || exec agy --no-server
  if [ -n "$HC_TERMINAL_ID" ] && [ -n "$OSC7577_TOKEN" ] && [[ "$self" == /* ]] &&
    [[ "$PWD" == /* && "$PWD" != *[[:cntrl:]]* ]]; then
    out=$(frame "$$" "$(date +%s)" "$PWD" bash "$self" --exec "$sid" 2>/dev/null)
    [ "${#out}" -le 8192 ] && printf '%s' "$out"
  fi
  # Don't let an old duplicate record for the same pid hold back the hook's reports
  rm -f "$STATE_DIR/agy-$$.key" "$STATE_DIR/agy-$$.time" 2>/dev/null
  exec agy --no-server --conversation "$sid"
}

main() {
  local input event sid root invocation input_cwd
  input=$(cat)
  [ -n "$HC_TERMINAL_ID" ] && [ -n "$OSC7577_TOKEN" ] || return
  { read -r event; read -r sid; read -r root; read -r invocation; read -r input_cwd; } < <(
    jq -r '.hookEventName // "", .conversationId // "", .rootConversationId // "",
      (.invocationNum // 0 | tostring), .cwd // "" | gsub("[\n\r]"; " ")' <<<"$input")
  case "$event" in PreInvocation | Stop) ;; *) return ;; esac
  # PreInvocation runs before every model call, and agy waits for it: handle only a turn's first
  [ "$invocation" = 0 ] || return
  [[ "$sid" =~ $SID_RE ]] || return
  # Skip subagent conversations: the parent conversation's hook reports
  [ -z "$root" ] || [ "$root" = "$sid" ] || return
  local self=${BASH_SOURCE[0]}
  [[ "$self" == /* ]] || return

  # agy starts hooks with `sh -c`: find the agy process among the ancestors
  local pid=$PPID owner="" i line ppid comm
  for ((i = 0; i < 20 && pid > 1; i++)); do
    line=$(ps -o ppid=,comm= -p "$pid") || return
    read -r ppid comm <<<"$line"
    if [ "${comm##*/}" = agy ]; then owner=$pid; break; fi
    pid=$ppid
  done
  [ -n "$owner" ] || return
  # Only the interactive TUI: not subcommands (acp, server and so on), non-interactive runs such as
  # -p, --hub or --remote-agent. Global options can come before a subcommand, so check every word.
  # An option value that happens to match stops the report, which is the safe side
  local words w
  read -r -a words <<<"$(ps -o args= -p "$owner")"
  for w in "${words[@]:1}"; do
    case "$w" in
    acp | agent | agents | agentview | changelog | conversations | help | install | login | logout | mcp | mic-serve | models | \
      plugin | plugins | remote-control | server | update | usage) return ;;
    -*) ;;
    *) continue ;;
    esac
    w=${w#-}
    w=${w#-}
    case "${w%%=*}" in p | print | prompt | hub | remote-agent) return ;; esac
  done

  # Hooks have no controlling terminal: write to agy's
  local tty
  tty=$(ps -o tty= -p "$owner" | tr -d '[:space:]')
  case "$tty" in "" | "?" | "??") return ;; esac

  # Resume in the conversation's folder. After /resume switches to another workspace's conversation
  # it differs from where agy started, so prefer the hook input's cwd
  local cwd=$input_cwd
  [[ "$cwd" == /* ]] || cwd=$(proc_cwd "$owner")
  [[ "$cwd" == /* && "$cwd" != *[[:cntrl:]]* ]] || return

  local argv=(bash "$self" --exec "$sid")

  # Write into agy's screen less often: don't resend the same report for 10 minutes
  local key last now
  key="$HC_TERMINAL_ID $owner $cwd ${argv[*]}"
  now=$(date +%s)
  mkdir -p "$STATE_DIR" && { read -r last <"$STATE_DIR/agy-$owner.time"; } 2>/dev/null
  if [ "$(cat "$STATE_DIR/agy-$owner.key" 2>/dev/null)" = "$key" ] && [ $((now - ${last:-0})) -lt 600 ]; then
    return
  fi

  local out
  out=$(frame "$owner" "$now" "$cwd" "${argv[@]}")
  [ "${#out}" -le 8192 ] || return
  [ -w "/dev/$tty" ] && printf '%s' "$out" >"/dev/$tty" || return
  printf '%s\n' "$key" >"$STATE_DIR/agy-$owner.key"
  printf '%s\n' "$now" >"$STATE_DIR/agy-$owner.time"
}

if [ "$1" = --exec ]; then
  wrapper "$2"
fi
exec 2>/dev/null
main >/dev/null
printf '{}\n'
exit 0
