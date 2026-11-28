#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"
ENV_FILE="${KAGE_ENV:-$HOME/.config/kage/env}"
HUB_NODE_OPTIONS="${NODE_OPTIONS:-}"
export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--disable-warning=ExperimentalWarning"

if [[ -t 1 && -z ${NO_COLOR:-} ]]; then
  FIRE=$'\033[38;2;45;190;160m' LANTERN=$'\033[38;2;230;145;40m' DIM=$'\033[2m' OFF=$'\033[0m'
else FIRE='' LANTERN='' DIM='' OFF=''; fi
say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
says() { printf '%s✦%s %s\n' "$FIRE" "$OFF" "$*"; }
point() { printf '  %s·%s %s\n' "$FIRE" "$OFF" "$*"; }
quietly() { printf '  %s%s%s\n' "$DIM" "$*" "$OFF"; }
next() { printf '%s%s%s %s%s%s\n' "$DIM" "$1" "$OFF" "$FIRE" "$2" "$OFF"; }
tells() { if [[ -t 2 && -z ${NO_COLOR:-} ]]; then printf '\033[38;2;230;145;40m◆ %s\033[0m\n' "$*"; else printf '◆ %s\n' "$*"; fi >&2; }
die() { tells "$*"; exit 1; }
usage() { tells "$*"; exit 2; }
words() { local n=0 skip=""; for a in "$@"; do if [[ -n $skip ]]; then skip=""; elif [[ $a == --jq ]]; then skip=1; elif [[ $a != -* ]]; then n=$((n + 1)); fi; done; echo "$n"; }
old_form() { tells "kage $1 is now kage $2. The old form stops working after the next release."; }
link_kage() { mkdir -p ~/.local/bin && ln -sf "$PWD/setup.sh" ~/.local/bin/kage && says "kage is on your PATH now (~/.local/bin/kage; new terminals need ~/.local/bin on PATH)."; }
verbs() { usage "kage $1 takes $(printf '%s\n' "$COMMANDS" | awk -F'|' -v n="$1" 'index($2, n" ")==1 {sub(n" ", "", $2); printf "%s%s", s, $2; s=", "}')."; }

COMMANDS='Set up|setup||Walk through the first setup, one step at a time. It puts kage on your PATH first if it is not there|kage setup
Set up|slack app|[name]|Write the Slack app for the name you tag, and open the link that creates it|kage slack app kage
Set up|slack save|[name]|Paste the Slack tokens into hidden prompts: the app token in Socket Mode, the signing secret over HTTP. Each token is checked with Slack|kage slack save
Set up|tunnel|[on or off]|Open a route for each connector another machine calls (GitHub, voice, job hooks on the internet; the meeting bot on your tailnet) through Tailscale, or close them all|kage tunnel on
Set up|connector list||List every connector, on or off, with the one step left|kage connector list
Set up|connector on|<name>|Turn one connector on. In a terminal it asks for each missing setting, and --no-ask only prints them: github (makes the Kage app, so people tag it on GitHub; --org adds an org), browser (pairs the Kage extension in Chrome), email, voice, whatsapp, meeting|kage connector on github
Set up|connector off|<name>|Turn one connector off, and name what stays outside Kage|kage connector off email
Set up|login||Save the Claude login Kage runs on, so its sessions use their own seat. Get the token with claude setup-token, signed in as Kage|kage login
Set up|doctor|[--fix]|Check every part, and print the command that fixes each problem. With --fix, run the fixes that touch only Kage files|kage doctor --fix
Set up|slack upgrade||Add the Slack scopes Kage needs and the app lacks: adds them to the app manifest with one Slack configuration token (or prints the lines to paste), then opens Reinstall and waits|kage slack upgrade
Set up|service|on or off|Let macOS or Linux keep Kage running: back after a crash, a reboot or a login|kage service on
Run|start|[kagelet]|Start Kage in the background (turns the service on the first time). With a kagelet: run it again after kage stop|kage start
Run|stop|[thread or kagelet] [--now or --cut-running]|Stop Kage once every running turn ends, or now with --cut-running. With a thread (link, place or key): end only its session, after its turn or --now. With a kagelet: pause it and keep its file|kage stop support
Run|restart|[--cut-running]|Restart the hub once every running turn ends; new messages wait and run after it|kage restart
Run|update|[--stable]|Pull the newest Kage now (or the latest release with --stable) and restart into it at the next quiet moment; local changes are left as they are|kage update
Run|config list||Every setting, its value and what it does|kage config list
Run|config get|<key>|One setting in full: its value, its default and what it does|kage config get harness.maxSessions
Run|config set|<key> <value>|Change one setting in config.json|kage config set harness.maxSessions 6
Run|config reload||Read the settings files again with no restart: who may tag Kage changes at once|kage config reload
Run|status|[--json]|One look at the hub (version, uptime, spend, starts by cause), every session and every kagelet|kage status
Run|logs|[lines, -f or kagelet]|Follow the hub log live, with the steps of every session (tools, replies), like tail -f. A number prints that many lines and exits. With a kagelet: its last runs, newest first, with cost, ok or failed, and its report|kage logs 200
Set up|completion|<bash, zsh or fish>|Print the tab completion script for your shell. Add eval "$(kage completion zsh)" to ~/.zshrc, or the same for bash; for fish, kage completion fish > ~/.config/fish/completions/kage.fish|kage completion zsh
Run|run||Run the hub in the foreground for a supervisor other than launchd or systemd (Docker: --init); output goes to kage logs|kage run
Run|cost|[days]|What each thread spent, most first, and the models it ran on (1 day unless you say)|kage cost 7
Run|telemetry|[show]|What this Kage sends and where: on or off, the endpoint, and the next batch with show|kage telemetry show
Run|stats|[days] [--json]|Spend and tokens per day, per connector, per kind of thread and per model, the share read from cache, runs, refusals, turn time, hub starts, reports to the Kage repo, and posts per kind with the token and channel type, plus how many were edited or deleted later (7 days unless you say)|kage stats 30
Run|release|[--dry-run]|Tag the next version on main, publish its notes and move the stable tag that installs follow (repo admin only). --dry-run prints the version and notes and changes nothing|kage release --dry-run
Run|dream|undo|Put the memory back to how it was before the last weekly dream|kage dream undo
Watch|schedule list|[--json]|Every schedule and reply watch, in every thread, paused ones too|kage schedule list
Watch|schedule add|--cron, --channel or --hook, --prompt, [--thread] [--probe] [--once]|Make a job with no model turn: a clock job, a probe, a channel watch or a webhook, in a thread (the DM with Kage by default)|kage schedule add --cron "0 9 * * 1-5" --prompt "post the standup"
Watch|schedule view|<id>|One job in full, with its last 10 runs|kage schedule view ab12cd34
Watch|schedule rm|<id>|Remove a job|kage schedule rm ab12cd34
Watch|schedule pause|<id>|Stop a job running and keep it, with its state|kage schedule pause ab12cd34
Watch|schedule resume|<id>|Run a paused job again|kage schedule resume ab12cd34
Watch|schedule tune|<id> --cron, --probe, --ignore, --reads, --writes or --needs|Change a job in place|kage schedule tune ab12cd34 --cron "*/10 * * * *"
Watch|top||The live console: every thread, its feed, attach and stop, by mouse or keys|kage top
Watch|thread list|[--json]|Every thread Kage has, newest first: place, key, live state and last activity|kage thread list
Watch|thread follow|[place or key] [--replies]|Follow every step every session takes, as it happens: every thread, or only the threads with exactly that place or key. --replies prints only replies|kage thread follow dm --replies
Watch|thread attach|[place or link]|Take a thread into this terminal, by its place or its Slack link in quotes; Kage gets it back when you quit|kage thread attach "https://example.slack.com/archives/C0123ABC/p1700000000123456"
Watch|thread send|[--wait] [--timeout 30m] <place> <message or ->|Tell a thread something as you; its session takes it after the current turn. --wait prints its replies and returns when the turn ends or it asks you something. - reads the message from stdin|kage thread send support use the staging db
Watch|thread stop|<thread> [--now]|End one thread session (link, place or key) once its turn ends, or now with --now|kage thread stop support
Watch|kagelet list||Every kagelet Kage manages: schedule, last and next run, cost today|kage kagelet list
Watch|kagelet add|<name>|Write a paused starter file for a new kagelet, to fill in and start|kage kagelet add triage
Watch|kagelet logs|<kagelet>|Its last runs, newest first, with cost, ok or failed, and its report|kage kagelet logs triage
Watch|kagelet start|<kagelet>|Run a kagelet again after kage kagelet stop|kage kagelet start triage
Watch|kagelet stop|<kagelet>|Pause a kagelet and keep its file|kage kagelet stop triage
People|person add|<person> or <app id> <owner>|Let a person tag Kage (a mention, member id, email, name or @handle), or an agent with the person or agent it answers to|kage person add priya
People|person rm|<person or app id>|Take a person or an agent off the list; whoever answers to them goes too|kage person rm priya
People|person list||Who may tag Kage besides you: each person, with their agents under them|kage person list
People|post|<dm or thread> <text>|Post as Kage in the DM with Kage or in a Slack thread Kage has. A token-shaped text goes only to the DM|kage post dm standup moved to 10
People|waiting list||What Kage waits on you for, newest first, with a link to each|kage waiting list
People|away|on [--until HH:MM] [note], or off|Set AFK mode: Kage watches threads that mention you and phones you for a P0. off ends it and says who wanted what|kage away on --until 18:30 at the dentist
People|relay|allow <place or key>, allow channel <#name or id>, deny <same> or list|Let one thread, or every thread in a channel, use the SSM relay (ssh to hosts behind AWS SSM) though a teammate asked for its work. list shows who may|kage relay allow prod-monitor
People|trust|list or revoke <id>|Show what Kage learned from your yeses, one line per teammate, kind and reach. revoke takes one back. Money, deletes, outside sends, production writes and secrets always ask|kage trust list
People|call||Kage phones you, and the call can do anything you can (needs KAGE_CALL_COMMAND)|kage call'

# old name|new name. An old name still runs for one release and says its new name on stderr. compat: remove after 2026-12-31
RENAMED='app|slack app
save|slack save
connect|connector list
claude-login|login
reload|config reload
set|config set
schedules|schedule list
watch|thread follow
attach|thread attach
tell|thread send
add|person add
remove|person rm
list|person list'

help_for() {
  if [[ -n ${2:-} && $2 != -* ]] && printf '%s\n' "$COMMANDS" | awk -F'|' -v n="$1 $2" '$2==n {f=1} END {exit !f}'; then cmd_help "$1 $2"; else cmd_help "$1"; fi
}

cmd_completion() {
  local top nouns n
  top="help $(printf '%s\n' "$COMMANDS" | awk -F'|' '{split($2, w, " "); print w[1]}' | awk '!seen[$0]++' | tr '\n' ' ' | sed 's/ $//')"
  nouns="$(printf '%s\n' "$COMMANDS" | awk -F'|' '{split($2, w, " "); if (w[2] != "") print w[1]}' | awk '!seen[$0]++')"
  verbs_of() { printf '%s\n' "$COMMANDS" | awk -F'|' -v n="$1" '{split($2, w, " "); if (w[1] == n && w[2] != "") { printf "%s%s", s, w[2]; s = " " }}'; }
  case "${1:-}" in
    bash|zsh)
      [[ $1 == zsh ]] && echo 'autoload -U +X bashcompinit && bashcompinit'
      echo '_kage() {'
      echo '  local cur=${COMP_WORDS[COMP_CWORD]}'
      printf '  if ((COMP_CWORD == 1)); then COMPREPLY=($(compgen -W "%s" -- "$cur")); return; fi\n' "$top"
      echo '  ((COMP_CWORD == 2)) || return'
      echo '  case ${COMP_WORDS[1]} in'
      for n in $nouns; do printf '    %s) COMPREPLY=($(compgen -W "%s" -- "$cur")) ;;\n' "$n" "$(verbs_of "$n")"; done
      echo '  esac'
      echo '}'
      echo 'complete -F _kage kage' ;;
    fish)
      printf 'complete -c kage -f -n __fish_use_subcommand -a "%s"\n' "$top"
      for n in $nouns; do printf 'complete -c kage -f -n "__fish_seen_subcommand_from %s" -a "%s"\n' "$n" "$(verbs_of "$n")"; done ;;
    *) usage "kage completion takes bash, zsh or fish." ;;
  esac
}

cmd_help() {
  local B= R=; [[ -t 1 ]] && B=$'\033[1m' R=$'\033[0m'
  if [[ -n "${1:-}" ]]; then
    local now; now="$(printf '%s\n' "$RENAMED" | awk -F'|' -v n="$1" '$1==n {print $2}')"
    [[ -z $now ]] || set -- "$now"
    local rows; rows="$(printf '%s\n' "$COMMANDS" | awk -F'|' -v n="$1" '$2==n || index($2, n" ")==1')"
    [[ -n $rows ]] || unknown "${1%% *}"
    while IFS='|' read -r _ n a d e; do printf "${B}kage %s${R} %s\n  %s\n  Example: %s\n" "$n" "$a" "$d" "$e"; done <<<"$rows"
    return
  fi
  printf "${B}kage${R}  tag @kage in Slack, and your own Claude Code does the work on this machine.\n"
  local group="" g n a d e
  while IFS='|' read -r g n a d e; do
    [[ $g == "$group" ]] || { printf "\n${B}%s${R}\n" "$g"; group=$g; }
    printf '  %-28s %s\n' "$n${a:+ $a}" "$d"
  done <<<"$COMMANDS"
  printf '\nkage help <command> shows one command with an example, and kage help <group> each command in it. Every list, logs and get takes --json, and --jq <filter>. Settings: docs/settings.md\n'
}

unknown() {
  local guess; guess="$(node -e 'import("./src/core/cli-help.ts").then(m=>{const s=m.suggest(process.argv[1],process.argv.slice(2));if(s)console.log(s)})' "$1" $(printf '%s\n' "$COMMANDS" | cut -d'|' -f2) 2>/dev/null || true)"
  printf 'No command "%s".%s Run kage help for the list.\n' "$1" "${guess:+ Did you mean kage $guess?}" >&2
  exit 2
}

quiet_first() {
  local cmd=$1 cut="" a; shift
  for a in "$@"; do case $a in --cut-running) cut=--cut-running ;; *) die "kage $cmd takes --cut-running." ;; esac; done
  [[ -z "${KAGE_CLAUDE:-}" ]] || die "This shell runs inside Kage, so kage $cmd would end this session too. The person runs kage $cmd in their own terminal."
  running || return 0
  node src/cli/quiet.ts "$cmd" $cut
}

kage_name() { NAME="$(cfg_get name)"; NAME="${NAME:-kage}"; }
# compat: remove after 2026-12-15: a hub started before the service existed runs in a tmux session (start.sh). kage service on moves it.
old_tmux() { command -v tmux >/dev/null && tmux has-session -t "=$NAME" 2>/dev/null; }
running() { kage_name; ./service.sh running 2>/dev/null || old_tmux; }
LOG="$(dirname "$ENV_FILE")/hub.log"

cmd_start() {
  kage_name
  if ./service.sh installed; then ./service.sh start
  else ./service.sh on || return 1; fi
  says "Waking up. Give me about 20 seconds."
  next "Check on me:" "kage doctor"
  if [[ "$(cfg_get harness.runtime)" == tmux && "$(cfg_get harness.route)" != plugin ]]; then
    echo "Threads open as tmux panes (dev route): each new pane shows a warning screen. Confirm it in tmux attach -t $NAME."
  fi
}

cmd_stop() {
  kage_name
  quiet_first stop "$@"
  if ./service.sh installed; then ./service.sh stop
  elif old_tmux; then tmux kill-session -t "=$NAME"
  else says "I'm not running."; return 0; fi
  says "Stopped. I'll keep your place in every thread."
  quietly "I stay down until kage start or your next login."
}

cmd_update() {
  local ref=origin/main old new
  [[ "${1:-}" == --stable ]] && ref=stable
  [[ -z "${1:-}" || "${1:-}" == --stable ]] || die "kage update takes nothing, or --stable for the latest release."
  [[ -z "${KAGE_CLAUDE:-}" ]] || { update_by_asking_the_hub "$@"; return; }
  [[ -d .git ]] || die "This install is not a git checkout. Run the install line again to update it."
  [[ -z "$(git status --porcelain --untracked-files=no)" ]] || die "This checkout has local changes, so it was left as it is: $(git status --porcelain --untracked-files=no | awk '{print $2}' | tr '\n' ' ')"
  git fetch -q --force origin main --tags
  [[ "$(git rev-list --count "$ref..HEAD")" == 0 ]] || die "This checkout has commits that are not on $ref, so it was left as it is."
  old="$(git rev-parse --short HEAD)"
  [[ "$(git rev-parse HEAD)" != "$(git rev-parse "$ref^{commit}")" ]] || { says "I'm already on the newest version."; return; }
  local packages="" up=""
  git diff --quiet HEAD "$ref" -- package-lock.json || packages=1
  running && up=1
  git merge -q --ff-only "$ref"
  new="$(git rev-parse --short HEAD)"
  says "Got the new version. ${DIM}($new)${OFF}"
  if [[ -n $up ]]; then quietly "I'll switch over when I'm not in the middle of anything${packages:+, after I install what it needs}."; fi
  whats_new "$(git log --format=%s "$old..$new")"
  [[ -n $up ]] && return
  if [[ -n $packages ]]; then
    quietly "Installing what the new version needs."
    npm ci --no-audit --no-fund --loglevel=error || die "Installing failed. Run npm ci in $PWD, then kage start."
  fi
  echo; next "I'm not running. Start me:" "kage start"
}

sentence() { [[ $1 == kage\ * ]] && printf %s "$1" || printf %s "$(printf %s "${1:0:1}" | tr '[:lower:]' '[:upper:]')${1:1}"; }

update_by_asking_the_hub() {
  local out head new packages subjects=""
  out="$(node src/cli/update.ts "$@")" || exit 1
  head="${out%%$'\n'*}"
  [[ $head != current ]] || { says "I'm already on the newest version."; return; }
  read -r _ _ new packages <<<"$head"
  [[ $packages == 1 ]] || packages=""
  [[ $out != *$'\n'* ]] || subjects="${out#*$'\n'}"
  says "Got the new version. ${DIM}($new)${OFF}"
  quietly "I'll switch over when I'm not in the middle of anything${packages:+, after I install what it needs}."
  whats_new "$subjects"
}

whats_new() {
  local new fixed
  new="$(printf %s "$1" | sed -nE 's/^feat(\([^)]*\))?!?: //p' | sed -E 's/ \(#[0-9]+\)$//')"
  fixed="$(printf %s "$1" | sed -nE 's/^fix(\([^)]*\))?!?: //p' | sed -E 's/ \(#[0-9]+\)$//')"
  if [[ -z $new && -z $fixed ]]; then quietly "Only changes under the hood this time."; return; fi
  if [[ -n $new ]]; then echo; echo "  What's new for you"; while IFS= read -r l; do point "$(sentence "$l")"; done <<<"$new"; fi
  if [[ -n $fixed ]]; then echo; echo "  Fixed"; while IFS= read -r l; do point "$(sentence "$l")"; done <<<"$fixed"; fi
}

cmd_restart() {
  quiet_first restart "$@"
  running || { says "I'm not running."; next "Start me:" "kage start"; return 1; }
  if ./service.sh installed; then ./service.sh restart && says "Restarting. I'll be back in about 10 seconds."; return; fi
  local pid; pid="$(awk '{print $4}' "$(dirname "$ENV_FILE")/status" 2>/dev/null || true)"
  if [[ -n $pid ]] && ps -p "$pid" -o command= 2>/dev/null | grep -q 'router.ts'; then
    kill "$pid" && says "Restarting. I'll be back in about 10 seconds."
  else
    tells "I'm between restarts. Give me 10 seconds, then try kage status."; return 1
  fi
}

cmd_status() {
  running || { tells "I'm not running. Start me with kage start."; exit 3; }
  node src/cli/status.ts "$@"
}

running_version() { cat "$(dirname "$ENV_FILE")/version" 2>/dev/null || echo unknown; }
disk_version() { node -e 'import("./src/runtime/auto-update.ts").then(m=>console.log(m.version(process.cwd())))'; }
cmd_version() {
  local disk run; disk="$(disk_version)"; run="$(running_version)"
  echo "kage $disk"
  if running && [[ $run != unknown && $run != "$disk" ]]; then quietly "I'm still running ${run%% *}. I'll switch over when I'm not in the middle of anything."; fi
}

cmd_logs() {
  kage_name
  if [[ -z "${1:-}" || "${1:-}" == -f ]]; then [[ -f $LOG ]] || die "No hub log yet: $LOG"; exec node src/cli/watch.ts --hub; fi
  local n="$1"; [[ $n =~ ^[0-9]+$ ]] || die "kage logs follows the log live. Give a number, like kage logs 200, to print that many lines and exit"
  if [[ -f $LOG ]]; then tail -n "$n" "$LOG"; return; fi
  old_tmux || { echo "No hub log yet. Start it: kage start"; return 1; }
  tmux capture-pane -p -J -t "=$NAME:router" -S - | grep -v '^$' | tail -n "$n"
}

valid_name() {
  NAME="$(printf '%s' "${1:-kage}" | tr '[:upper:]' '[:lower:]')"
  [[ "$NAME" =~ ^[a-z][a-z0-9-]{1,20}$ ]] || die "Use a short lowercase word: letters, digits, dashes."
}

cmd_check() {
  command -v node >/dev/null || die "Node.js 22.18 or newer is required: https://nodejs.org (macOS: brew install node)"
  node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=18)?0:1)' \
    || die "Node $(node -v) is too old: Kage runs TypeScript directly, which needs Node 22.18+ (macOS: brew upgrade node)."
  command -v claude >/dev/null || die "Claude Code is required: https://code.claude.com/docs/en/quickstart"
  local tm=""
  if [[ "$(cfg_get harness.runtime)" == tmux ]]; then
    command -v tmux >/dev/null || die "tmux is required for KAGE_RUNTIME=tmux (macOS: brew install tmux)"
    tm=", tmux"
  fi
  echo "ok: node $(node -v), $(claude --version | head -1)$tm"
}

cmd_app() {
  valid_name "${1:-}"
  local manifest; manifest="$(dirname "$ENV_FILE")/slack-manifest.json"
  mkdir -p "$(dirname "$manifest")"
  KAGE_NAME="$NAME" node src/cli/manifest.ts > "$manifest" || exit 1
  URL="https://api.slack.com/apps?new_app=1&manifest_json=$(node -e 'process.stdout.write(encodeURIComponent(require("fs").readFileSync(process.argv[1],"utf8")))' "$manifest")"
  (open "$URL" 2>/dev/null || xdg-open "$URL" 2>/dev/null || true) &
  cat <<EOF
Manifest: $manifest
Create link (opened in the browser if possible):
$URL

In the browser:
  1. Pick your workspace, then click Next and Create.
     (If the form is empty, choose "From a manifest" and paste the manifest file above.)
$(if [[ "$(node src/cli/config.ts transport 2>/dev/null)" == http ]]; then
  echo "  2. Basic Information > App Credentials: copy the Signing Secret."
else
  echo "  2. Basic Information > App-Level Tokens > Generate: any name, scope connections:write."
  echo "     Copy the token (xapp-...)."
fi)
  3. Install App > Install to Workspace > Allow.
     Copy the User OAuth Token (xoxp-...) and the Bot User OAuth Token (xoxb-...).
If Slack says the app needs approval, a workspace admin has to approve it once.
EOF
}

slack_check() {
  local api=auth.test; [[ "$1" == xapp-* ]] && api=apps.connections.open
  printf 'header = "Authorization: Bearer %s"\n' "$1" | curl -s -X POST "${KAGE_SLACK_API:-https://slack.com/api}/$api" -K - \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s);if(!r.ok){console.error("Slack says: "+r.error);process.exit(1)}console.log(r.user_id||"ok")})'
}

cfg_get() { node src/cli/config.ts get "$1" 2>/dev/null || true; }
has_settings() { [[ -f "$(dirname "$ENV_FILE")/config.json" || -f "$ENV_FILE" ]]; }

cmd_save() {
  valid_name "${1:-$(cfg_get name)}"
  local APP="" USR="" BOT="" SIG="" t input transport
  transport="$(node src/cli/config.ts transport 2>/dev/null || echo socket)"
  if [[ -t 0 ]]; then
    local a u b
    if [[ $transport == http ]]; then
      a="$(node src/cli/ask-secret.ts signing "Signing secret (Basic Information > App Credentials): ")" || exit 1
    else
      a="$(node src/cli/ask-secret.ts app "App-level token (xapp-...): ")" || exit 1
    fi
    u="$(node src/cli/ask-secret.ts user "User OAuth token (xoxp-...): ")" || exit 1
    b="$(node src/cli/ask-secret.ts bot "Bot token (xoxb-...): ")" || exit 1
    input="$a $u $b"
  else
    input="$(cat)"
  fi
  for t in $input; do
    if [[ $t =~ ^[0-9a-f]{32}$ ]]; then SIG=$t; continue; fi
    case "$t" in xapp-*) APP=$t ;; xoxp-*) USR=$t ;; xoxb-*) BOT=$t ;; *) die "Not a Slack token: ${t:0:5}..." ;; esac
  done
  if [[ $transport == http ]]; then
    [[ -n $SIG && -n $USR && -n $BOT ]] || die "Slack is set to HTTP: need the signing secret, xoxp-... and xoxb-... on stdin"
  else
    [[ -n $APP && -n $USR && -n $BOT ]] || die "Need all three tokens on stdin: xapp-..., xoxp-..., xoxb-..."
  fi
  if [[ -n $APP ]]; then slack_check "$APP" >/dev/null || die "App-level token (xapp-) rejected."; fi
  local OWNER; OWNER="$(slack_check "$USR")" || die "User token (xoxp-) rejected."
  slack_check "$BOT" >/dev/null || die "Bot token (xoxb-) rejected."

  mkdir -p "$(dirname "$ENV_FILE")" && chmod 700 "$(dirname "$ENV_FILE")"
  umask 077
  printf '%s %s %s %s\n' "$APP" "$USR" "$BOT" "$SIG" | node src/cli/config.ts save "$NAME" || die "Could not write the settings in $(dirname "$ENV_FILE")."
  says "Saved. I'm @$NAME, and I answer to you ($OWNER)."
  quietly "The tokens are in $(dirname "$ENV_FILE")/secrets.json, readable only by you."
}

cmd_claude_login() {
  local t
  if [[ -t 0 ]]; then
    tells "Run claude setup-token signed in as my own Claude account, then paste the token it prints."
    t="$(node src/cli/ask-secret.ts claude "Claude token (sk-ant-oat...): ")" || exit 1
  else
    t="$(cat)"
  fi
  umask 077
  printf '%s\n' "$t" | node src/cli/config.ts save-claude || exit 1
  says "Saved. I'll switch to this Claude login when I'm not in the middle of anything."
}


[[ "${1:-}" == --version ]] && { cmd_version; exit 0; }
renamed_to="$(printf '%s\n' "$RENAMED" | awk -F'|' -v n="${1:-}" '$1==n {print $2}')"
if [[ -n $renamed_to ]]; then
  tells "kage $1 is now kage $renamed_to. The old name stops working after the next release."
  case "$1 ${2:-} ${3:-}" in
    "connect  "*|"connect --"*) set -- connector list "${@:2}" ;;
    "connect "*" off") set -- connector off "$2" "${@:4}" ;;
    connect*) set -- connector on "${@:2}" ;;
    *) set -- $renamed_to "${@:2}" ;;
  esac
fi

for a in "$@"; do [[ $a == -h || $a == --help ]] && { [[ $1 == "$a" || $1 == help ]] && cmd_help || help_for "$@"; exit 0; }; done


case "${1:-}" in
  "") if has_settings; then node src/cli/home-screen.ts "$(running && echo up || echo down)"; else node src/cli/setup-flow.ts; fi ;;
  help) cmd_help "${*:2}" ;;
  setup) command -v kage >/dev/null || link_kage; node src/cli/setup-flow.ts ;;
  check) cmd_check ;;
  connector) case "${2:-}" in
      list) node src/cli/connect.ts "${@:3}" ;;
      on) [[ $# -gt 2 ]] || usage "kage connector on takes a connector name."; node src/cli/connect.ts "${@:3}" ;;
      off) [[ $# -gt 2 ]] || usage "kage connector off takes a connector name."; node src/cli/connect.ts "$3" off "${@:4}" ;;
      *) verbs connector ;;
    esac ;;
  tunnel) node src/cli/tunnel.ts "${2:-on}" ;;
  login) cmd_claude_login ;;
  completion) cmd_completion "${2:-}" ;;
  post) node src/cli/post.ts "${@:2}" ;;
  away) node src/cli/away.ts "${@:2}" ;;
  waiting) case "${2:-}" in
      list) node src/cli/waiting.ts "${@:3}" ;;
      *) verbs waiting ;;
    esac ;;
  doctor) node src/cli/doctor/run.ts "${@:2}" ;;
  slack) case "${2:-}" in
      app) cmd_app "${3:-}" ;;
      save) cmd_save "${3:-}" ;;
      upgrade) node src/cli/slack.ts upgrade ;;
      *) verbs slack ;;
    esac ;;
  link) link_kage ;;
  service) ./service.sh "${2:-}" ;;
  run) NODE_OPTIONS="$HUB_NODE_OPTIONS" exec node hub.ts ;;
  start) if [[ $# -gt 1 ]]; then old_form "start <kagelet>" "kagelet start <kagelet>"; node src/cli/stop.ts --resume "${@:2}"; else cmd_start; fi ;;
  stop) if [[ " ${*:2} " == *" --now "* ]] || { [[ $# -gt 1 ]] && printf '%s\n' "${@:2}" | grep -qv '^--'; }; then old_form "stop <thread or kagelet>" "thread stop or kage kagelet stop"; node src/cli/stop.ts "${@:2}"; else cmd_stop "${@:2}"; fi ;;
  restart) cmd_restart "${@:2}" ;;
  update) cmd_update "${@:2}" ;;
  config) case "${2:-}" in
      list) node src/cli/config.ts show "${@:3}" ;;
      get) [[ $(words "${@:3}") -eq 1 ]] || usage "kage config get takes one key."; node src/cli/config.ts show "${@:3}" ;;
      set) node src/cli/config.ts set "${@:3}" ;;
      reload) node src/cli/reload.ts ;;
      *) verbs config ;;
    esac ;;
  status) cmd_status "${@:2}" ;;
  logs) if [[ ${2:-} =~ ^[a-z] ]]; then old_form "logs <kagelet>" "kagelet logs <kagelet>"; node src/cli/kagelet-logs.ts "$2"; else cmd_logs "${2:-}"; fi ;;
  cost) node src/cli/cost.ts "${@:2}" ;;
  stats) node src/cli/stats.ts "${@:2}" ;;
  telemetry) node src/cli/telemetry.ts "${@:2}" ;;
  schedule) case "${2:-}" in
      list) node src/cli/schedules.ts "${@:3}" ;;
      add|view|rm|pause|resume|tune) node src/cli/schedule.ts "${@:2}" ;;
      *) verbs schedule ;;
    esac ;;
  release) node src/cli/release.ts "${@:2}" ;;
  dream) node src/cli/dream.ts "${@:2}" ;;
  top) node src/cli/top.ts "${@:2}" ;;
  thread) case "${2:-}" in
      list) node src/cli/threads.ts "${@:3}" ;;
      follow) node src/cli/watch.ts "${@:3}" ;;
      attach) node src/cli/attach.ts "${@:3}" ;;
      send) node src/cli/tell.ts "${@:3}" ;;
      stop) [[ $# -gt 2 ]] || usage "kage thread stop takes a thread: its Slack link in quotes, its place or its key."; node src/cli/stop.ts --thread "${@:3}" ;;
      *) verbs thread ;;
    esac ;;
  kagelet) case "${2:-}" in
      list) node src/cli/registry.ts list --kagelets "${@:3}" ;;
      add) [[ $# -eq 3 ]] || usage "kage kagelet add takes one kagelet name."; node src/cli/registry.ts add kagelet "$3" ;;
      logs) [[ $(words "${@:3}") -eq 1 ]] || usage "kage kagelet logs takes one kagelet name."; node src/cli/kagelet-logs.ts "${@:3}" ;;
      start) [[ $# -eq 3 ]] || usage "kage kagelet start takes one kagelet name."; node src/cli/stop.ts --resume "$3" ;;
      stop) [[ $# -eq 3 ]] || usage "kage kagelet stop takes one kagelet name."; node src/cli/stop.ts --kagelet "$3" ;;
      *) verbs kagelet ;;
    esac ;;
  relay) node src/cli/relay.ts "${@:2}" ;;
  trust) node src/cli/trust.ts "${@:2}" ;;
  person) case "${2:-}" in
      add) node src/cli/registry.ts add "${@:3}" ;;
      rm) node src/cli/registry.ts remove "${@:3}" ;;
      list) node src/cli/registry.ts list --people "${@:3}" ;;
      *) verbs person ;;
    esac ;;
  call) node src/cli/call.ts ;;
  export-crons) node src/cli/export-crons.ts "${@:2}" ;;
  *) unknown "$1" ;;
esac
