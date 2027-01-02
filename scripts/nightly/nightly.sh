#!/bin/bash
# Nightly maintenance of Routista. See docs/technical/NIGHTLY_MAINTENANCE.md.
#   nightly.sh             the real run (launchd, 03:00), only in the job's own clone
#   nightly.sh --dry-run   full analysis; nothing is pushed, merged, posted or emailed
set -uo pipefail
umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HERE="$ROOT/scripts/nightly"
STATE="$ROOT/.nightly"
REPO="JakubAnderwald/routista"
SESSION_TIMEOUT_SEC="${NIGHTLY_TIMEOUT_SEC:-10800}"
export PATH="$HOME/.local/share/claude-stable/bin:$STATE/tools/node/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export DISABLE_AUTOUPDATER=1 GIT_TERMINAL_PROMPT=0 CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0

log() { echo "[$(date '+%H:%M:%S')] $*" | tee -a "$LOG"; }
limited() { node "$HERE/run-with-timeout.mjs" "$@"; }

# Mails $STATE/report.md. The model that sends it can do nothing else.
send_email() {
  local to out
  to="$(sed -n 's/^NIGHTLY_EMAIL=//p' "$HOME/routista-secrets/nightly.env")"
  [[ -n "$to" ]] || { log "ERROR: NIGHTLY_EMAIL is not set"; return 1; }
  out="$( { sed "s/{{TO}}/$to/" "$HERE/email-prompt.md"; echo; cat "$STATE/report.md"; } | limited 300 \
    claude -p --model sonnet --permission-mode dontAsk --tools ToolSearch \
      --allowedTools "ToolSearch,mcp__claude_ai_Gmail__send_message" 2>&1)"
  echo "$out" >> "$LOG"
  grep -q '^EMAIL SENT$' <<<"$out"
}

# Email first. Without it, a GitHub issue and a notification on the Mac.
report_failure() {
  log "ERROR: $1"
  [[ "$DRY_RUN" == 1 ]] && return
  { echo "NOTIFY: yes"; echo "SUBJECT: Routista nightly run failed"; echo; echo "$1"; echo
    echo "Log on the Mac mini: $LOG"
    [[ -s "$STATE/run.json" ]] && { echo; echo "Merges and stop reason so far:"; cat "$STATE/run.json"; }
  } > "$STATE/report.md"
  send_email && return
  osascript -e 'display notification "Nightly run failed, and so did the email" with title "Routista"' 2>/dev/null
  gh issue create -R "$REPO" --label needs-guidance --title "Nightly run failed ($(date +%F))" \
    --body "The nightly run failed and could not send an email. Details are in the log on the Mac mini. <!-- routista-nightly -->" \
    >> "$LOG" 2>&1 || log "ERROR: could not open an issue either"
}

main() {
  DRY_RUN=0
  [[ "${1:-}" == "--dry-run" ]] && DRY_RUN=1
  mkdir -p "$STATE/logs"
  LOG="$STATE/logs/$(date +%F).log"
  find "$STATE/logs" -type f -name '*.log' -mtime +30 -delete

  [[ -e "$STATE/PAUSED" ]] && { log "Paused ($STATE/PAUSED exists)"; exit 0; }
  if ! mkdir "$STATE/lock" 2>/dev/null; then
    kill -0 "$(cat "$STATE/lock/pid" 2>/dev/null || echo 0)" 2>/dev/null && { log "Another run is active"; exit 0; }
    log "Taking over the lock of a run that died"
  fi
  echo $$ > "$STATE/lock/pid"
  trap 'rm -f "$STATE/lock/pid"; rmdir "$STATE/lock" 2>/dev/null' EXIT

  log "=== Nightly maintenance started (dry_run=$DRY_RUN) ==="
  cd "$ROOT" || exit 1
  # Only the clone made by install.sh is ever reset: a reset elsewhere would destroy work.
  if [[ -e "$STATE/OWN_CLONE" ]]; then
    if ! { git fetch -q --prune origin && git checkout -q -f main && git reset -q --hard origin/main; } >> "$LOG" 2>&1; then
      report_failure "Could not update the clone from GitHub."; exit 1
    fi
  elif [[ "$DRY_RUN" == 0 ]]; then
    log "ERROR: not the job's own clone; only --dry-run works here"; exit 1
  fi

  rm -f "$STATE/report.md" "$STATE/run.json" "$STATE/input.json"
  rm -rf "$STATE/merge.lock"  # no other run is active, so this is left over from a killed one
  local summary rc
  summary="$(limited 300 node "$HERE/collect.mjs" 2>> "$LOG")"; rc=$?
  log "Collected: $summary"
  [[ $rc -eq 10 ]] && { log "=== Quiet night, nothing to do ==="; exit 0; }
  [[ $rc -ne 0 ]] && { report_failure "Could not read tonight's work (GitHub, Sentry or npm), exit $rc."; exit 1; }

  if [[ -e "$STATE/OWN_CLONE" ]]; then
    if ! limited 900 npm ci >> "$LOG" 2>&1; then report_failure "npm ci failed on main."; exit 1; fi
    ln -sfn "$STATE/tools/node_modules/playwright" node_modules/playwright
    ln -sfn "$STATE/tools/node_modules/playwright-core" node_modules/playwright-core
  fi

  export NIGHTLY_DRY_RUN="$DRY_RUN"
  # A merge with its production check and rollback can take almost an hour.
  NIGHTLY_MERGE_CUTOFF="$(($(date +%s) + SESSION_TIMEOUT_SEC - 3600))"
  export NIGHTLY_MERGE_CUTOFF
  local deny=(
    "Bash(gh pr merge:*)" "Bash(gh secret:*)" "Bash(gh repo:*)" "Bash(gh auth:*)"
    "Bash(git push origin main:*)" "Bash(git push origin HEAD:main:*)" "Bash(git push --force:*)" "Bash(git push -f:*)"
    "Bash(vercel:*)" "Read(~/routista-secrets/**)" "Read(~/drafto-secrets/**)"
  )
  [[ "$DRY_RUN" == 1 ]] && deny+=("Bash(git push:*)" "Bash(gh api:*)" "Bash(gh pr create:*)" "Bash(gh pr comment:*)" "Bash(gh pr edit:*)"
    "Bash(gh pr close:*)" "Bash(gh issue create:*)" "Bash(gh issue comment:*)" "Bash(gh issue edit:*)" "Bash(gh issue close:*)")
  local denied; denied="$(IFS=,; echo "${deny[*]}")"
  { echo "Mode: $([[ "$DRY_RUN" == 1 ]] && echo "DRY RUN. Analyse and plan fixes, but push, merge and post nothing." || echo REAL)"
    echo "Now: $(date '+%A %F %H:%M'). Finish by $(date -r "$(($(date +%s) + SESSION_TIMEOUT_SEC - 900))" '+%H:%M'). Last merge can start at $(date -r "$NIGHTLY_MERGE_CUTOFF" '+%H:%M')."
    echo; cat "$HERE/prompt.md"
  } | limited "$SESSION_TIMEOUT_SEC" claude -p --permission-mode auto --no-chrome --strict-mcp-config \
      --allowedTools "Bash(node scripts/nightly/merge.mjs:*),Bash(node scripts/nightly/sentry-done.mjs:*),Bash(node scripts/nightly/audit-wait.mjs:*),Edit(.nightly/report.md)" \
      --disallowedTools "$denied" >> "$LOG" 2>&1
  rc=$?
  log "Session ended with exit $rc"

  if [[ $rc -eq 124 ]]; then report_failure "The session hit its $((SESSION_TIMEOUT_SEC / 60)) minute limit."; exit 1; fi
  if [[ $rc -ne 0 || ! -s "$STATE/report.md" ]]; then report_failure "The Claude session failed (exit $rc) or left no report."; exit 1; fi
  if [[ "$DRY_RUN" == 1 ]]; then cat "$STATE/report.md"; log "=== Dry run finished ==="; exit 0; fi

  # Merges and a stopped night are always reported, whatever the session decided.
  if head -1 "$STATE/report.md" | grep -q '^NOTIFY: yes' || [[ -e "$STATE/run.json" ]]; then
    if [[ -e "$STATE/run.json" ]]; then { echo; echo "Recorded by merge.mjs:"; cat "$STATE/run.json"; } >> "$STATE/report.md"; fi
    if send_email; then log "Email sent"; else report_failure "The run finished, but its report could not be emailed."; exit 1; fi
  fi
  log "=== Nightly maintenance finished ==="
}

# bash reads a script as it runs it, and the reset above can replace this file.
main "$@"; exit
