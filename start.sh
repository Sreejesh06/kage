#!/usr/bin/env bash
# compat: remove after 2026-12-15 (with old_tmux in setup.sh and stop_old_tmux in service.sh).
exec "$(cd "$(dirname "$0")" && pwd)/setup.sh" start
