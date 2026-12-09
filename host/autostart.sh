#!/usr/bin/env bash
# Start the PyPortal bridge when Windows starts.
#   ./autostart.sh install     systemd user service + Windows Startup entry
#   ./autostart.sh uninstall   remove both
#   ./autostart.sh status      show the service status
#
# Two parts:
#  - pyportal-bridge.service (systemd --user, with linger) runs the bridge as soon
#    as the WSL distro boots, and restarts it if it exits.
#  - A script in the Windows Startup folder boots WSL at logon and keeps it
#    running (WSL shuts an idle distro down, even with services running).
set -eu
DIR="$(cd "$(dirname "$0")" && pwd)"
UNIT=pyportal-bridge.service
UNIT_FILE="$HOME/.config/systemd/user/$UNIT"
WIN_STARTUP="$(wslpath "$(cmd.exe /c 'echo %APPDATA%' 2>/dev/null | tr -d '\r')")/Microsoft/Windows/Start Menu/Programs/Startup"
VBS="$WIN_STARTUP/pyportal-wsl-keepalive.vbs"
DISTRO="${WSL_DISTRO_NAME:?not running inside WSL}"

case "${1:-}" in
install)
    PY="$(command -v python.exe)" || { echo "python.exe not found on PATH" >&2; exit 1; }
    mkdir -p "$(dirname "$UNIT_FILE")"
    cat >"$UNIT_FILE" <<UNIT
[Unit]
Description=PyPortal Claude buddy bridge

[Service]
Environment=PATH=$(dirname "$PY"):/usr/local/bin:/usr/bin:/bin
ExecStart=$DIR/start_bridge.sh --service
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
UNIT
    loginctl enable-linger "$USER" 2>/dev/null || sudo loginctl enable-linger "$USER"
    "$DIR/start_bridge.sh" --stop || true    # hand over from a hook-started bridge
    systemctl --user daemon-reload
    systemctl --user enable --now "$UNIT"
    printf 'CreateObject("WScript.Shell").Run "wsl.exe -d %s --exec sleep infinity", 0, False\r\n' \
        "$DISTRO" >"$VBS"
    echo "Installed. Windows Startup entry: $VBS"
    ;;
uninstall)
    systemctl --user disable --now "$UNIT" 2>/dev/null || true
    rm -f "$UNIT_FILE" "$VBS"
    systemctl --user daemon-reload
    echo "Removed. (Linger left on; undo with: sudo loginctl disable-linger $USER)"
    ;;
status)
    systemctl --user status "$UNIT" --no-pager || true
    [ -f "$VBS" ] && echo "Windows Startup entry: present" || echo "Windows Startup entry: missing"
    ;;
*)
    sed -n '2,5p' "$0"; exit 1 ;;
esac
