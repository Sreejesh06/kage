#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${KAGE_ENV:-$HOME/.config/kage/env}"
cfg() { KAGE_ENV="$ENV_FILE" node "$DIR/src/cli/config.ts" get "$1" 2>/dev/null || true; }
NAME="$(cfg name)"; NAME="${NAME:-kage}"
WORK="$(cfg harness.cwd)"; WORK="${WORK:-${KAGE_CWD:-$HOME}}"
LABEL="dev.kage.hub.$NAME"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
UNIT="kage-$NAME.service"
UNIT_FILE="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/$UNIT"
GUI="gui/$(id -u)"
LOG="$(dirname "$ENV_FILE")/hub.log"
NODE="$(command -v node || true)"

kind() {
  case "$(uname -s)" in
    Darwin) echo launchd ;;
    Linux) if command -v systemctl >/dev/null && systemctl --user show-environment >/dev/null 2>&1; then echo systemd; else echo none; fi ;;
    *) echo none ;;
  esac
}

plist_text() {
  cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$NODE</string><string>$DIR/hub.ts</string></array>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>$PATH</string>
    <key>KAGE_ENV</key><string>$ENV_FILE</string>
  </dict>
  <key>WorkingDirectory</key><string>$WORK</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict></plist>
EOF
}

unit_text() {
  local p="${PATH//%/%%}" e="${ENV_FILE//%/%%}" w="${WORK//%/%%}" d="${DIR//%/%%}" n="${NODE//%/%%}" l="${LOG//%/%%}"
  cat <<EOF
[Unit]
Description=Kage hub ($NAME)
StartLimitIntervalSec=0

[Service]
ExecStart="$n" "$d/hub.ts"
WorkingDirectory=$w
Environment="PATH=$p" "KAGE_ENV=$e"
StandardOutput=append:$l
StandardError=append:$l
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
EOF
}

# compat: remove after 2026-12-15: the hub that start.sh ran in tmux stops before the service starts: a new hub that finds it answering would exit.
stop_old_tmux() {
  if command -v tmux >/dev/null && tmux has-session -t "=$NAME" 2>/dev/null; then
    tmux kill-session -t "=$NAME" && echo "Stopped the old tmux session $NAME."
  fi
}
remove_old_login_item() {
  local old="$HOME/Library/LaunchAgents/dev.kage.start.plist"
  if [[ -f $old ]] && grep -q "$DIR/start.sh" "$old"; then
    launchctl bootout "$GUI/dev.kage.start" 2>/dev/null || true
    rm -f "$old" && echo "Removed the old login item (dev.kage.start)."
  fi
}

on() {
  [[ "$DIR$ENV_FILE$WORK$PATH$NODE" =~ [\'\"\\\&\<\>] ]] && { echo "Move kage, its config folder or harness.cwd, and every PATH folder, to paths without quotes, backslashes, & or angle brackets." >&2; exit 1; }
  [[ -n $NODE ]] || { echo "node is not on PATH." >&2; exit 1; }
  if [[ -n "${TMUX:-}" && "$(tmux display-message -p '#S' 2>/dev/null)" == "$NAME" ]]; then
    echo "Run this from a terminal outside the tmux session $NAME." >&2; exit 1
  fi
  (cd "$DIR" && { [[ package-lock.json -ot node_modules/.package-lock.json ]] || npm ci --no-audit --no-fund --loglevel=error; }) \
    || { echo "npm ci failed: run it in $DIR and read the error." >&2; exit 1; }
  case "$(kind)" in
    launchd)
      stop_old_tmux
      mkdir -p "$(dirname "$PLIST")"
      plist_text >"$PLIST"
      launchctl bootout "$GUI/$LABEL" 2>/dev/null || true
      for _ in {1..50}; do launchctl print "$GUI/$LABEL" >/dev/null 2>&1 || break; sleep 0.2; done
      launchctl bootstrap "$GUI" "$PLIST"
      echo "On: macOS keeps $NAME running and starts it at login (LaunchAgent $LABEL)."
      remove_old_login_item ;;
    systemd)
      stop_old_tmux
      mkdir -p "$(dirname "$UNIT_FILE")"
      unit_text >"$UNIT_FILE"
      systemctl --user daemon-reload
      systemctl --user enable --now "$UNIT" 2>&1 | grep -v '^Created symlink' || true
      echo "On: systemd keeps $NAME running (user unit $UNIT)."
      [[ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null)" == yes ]] \
        || echo "To start it at boot with no login, run once: sudo loginctl enable-linger $(id -un)" ;;
    *) echo "No launchd or systemd user session here. Run kage run under your own supervisor (Docker needs --init)." >&2; exit 1 ;;
  esac
}

off() {
  case "$(kind)" in
    launchd) launchctl bootout "$GUI/$LABEL" 2>/dev/null || true; rm -f "$PLIST" ;;
    systemd) systemctl --user disable --now "$UNIT" 2>/dev/null || true; rm -f "$UNIT_FILE"; systemctl --user daemon-reload ;;
  esac
  echo "Off: $NAME is stopped and no longer starts by itself."
}

installed() { [[ -f $PLIST || -f $UNIT_FILE ]]; }
stale() { grep -qs KAGE_CWD "$PLIST" "$UNIT_FILE" && return 0; return 1; }

running() {
  case "$(kind)" in
    launchd) launchctl print "$GUI/$LABEL" 2>/dev/null | grep -q 'state = running' ;;
    systemd) systemctl --user is-active --quiet "$UNIT" ;;
    *) return 1 ;;
  esac
}

start() {
  installed || { echo "The service is off. Turn it on: kage service on" >&2; exit 1; }
  case "$(kind)" in
    launchd) launchctl print "$GUI/$LABEL" >/dev/null 2>&1 && launchctl kickstart "$GUI/$LABEL" || launchctl bootstrap "$GUI" "$PLIST" ;;
    systemd) systemctl --user start "$UNIT" ;;
  esac
}
stop() {
  case "$(kind)" in
    launchd) launchctl bootout "$GUI/$LABEL" 2>/dev/null || true ;;
    systemd) systemctl --user stop "$UNIT" ;;
  esac
}
restart() {
  case "$(kind)" in
    launchd) launchctl kickstart -k "$GUI/$LABEL" ;;
    systemd) systemctl --user restart "$UNIT" ;;
  esac
}

[[ "${BASH_SOURCE[0]}" == "$0" ]] || return 0
case "${1:-}" in
  on|off|start|stop|restart|running|installed|stale|kind) "$1" ;;
  *) echo "Usage: kage service on | off" >&2; exit 2 ;;
esac
