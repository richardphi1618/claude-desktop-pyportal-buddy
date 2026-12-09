# Claude Desktop Buddy (PyPortal)

An animated buddy on an Adafruit PyPortal that shows what Claude Code and
OpenCode are doing (either one, or both at once).
When Claude has been idle for 3 minutes, the screen falls back to a weather
display. The PyPortal doesn't use Wi-Fi: the bridge on the PC fetches the weather
and the local time and sends both over USB. While Spotify is playing, the buddy wears headphones. If
Claude is idle, the screen shows the buddy listening, with the song and artist,
instead of the weather.

```mermaid
flowchart LR
    subgraph WSL["WSL"]
        CC["Claude Code session(s)"]
        HOOK["host/pyportal_hook.py"]
        SPOOL[("~/.claude/pyportal/events.jsonl")]
        CC -- "hook event JSON (stdin)" --> HOOK
        HOOK -- "append one compact line" --> SPOOL
        HOOK -. "starts if not running" .-> START["host/start_bridge.sh"]
        OC["OpenCode session(s)"]
        PLUGIN["host/opencode-plugin"]
        OC -- "server event stream" --> PLUGIN
        PLUGIN -- "append the same lines" --> SPOOL
        PLUGIN -. "starts if not running" .-> START
    end

    subgraph WIN["Windows"]
        BRIDGE["host/pyportal_bridge.py<br/>(python.exe + pyserial)<br/>Model: sessions, priority,<br/>hold, tap override"]
        MEDIA["Windows now-playing<br/>(Spotify)"]
        OWM["OpenWeather API<br/>+ PC local time"]
        MEDIA -- "song / artist" --> BRIDGE
        OWM -- "every 10 min" --> BRIDGE
    end

    subgraph DEV["PyPortal (CircuitPython)"]
        CODE["device/code.py<br/>main loop"]
        BUDDY["device/claude_buddy.py<br/>animations"]
        WX["device/weather_view.py"]
        HW["Touchscreen + NeoPixel"]
        CODE --> BUDDY
        CODE --> WX
        CODE <--> HW
    end

    START -. "launches" .-> BRIDGE
    SPOOL -- "tail -F" --> BRIDGE
    BRIDGE -- "JSON state snapshots<br/>USB serial 115200" --> CODE
    CODE -- "@tap + log prints" --> BRIDGE
```

The hook only records events. The bridge decides which session to show and adds
the weather, time and music. The PyPortal draws whatever snapshot it receives.
A tap on the screen goes back to the bridge as `@tap`, and the bridge switches
to the next session.

## Pieces
- `device/`: CircuitPython code (`code.py`, `claude_buddy.py`, `weather_view.py`). It uses the fonts, icons and `weather_background.bmp` that are already on the device. Deploy with `./deploy.sh`, which finds the CIRCUITPY drive automatically.
- `host/pyportal_hook.py`: registered for the SessionStart, UserPromptSubmit, Pre/PostToolUse, Notification, Stop, SubagentStop, PreCompact and SessionEnd hooks in `~/.claude/settings.json`. It also starts the bridge if it isn't running.
- `host/opencode-plugin/`: the OpenCode equivalent of the hook (see [OpenCode](#opencode)).
- Spotify: the bridge reads Windows' now-playing info (the same info as the volume flyout), so Spotify has to be playing on this PC. It needs `python.exe -m pip install winrt-Windows.Media.Control winrt-Windows.Foundation winrt-Windows.Foundation.Collections`. Without those packages the bridge still runs, just without music. To watch other players, change `MUSIC_APPS` in `pyportal_bridge.py`.
- Weather: the bridge fetches OpenWeather every 10 minutes. It needs `host/weather_config.json` (gitignored), containing `{"token": "<OpenWeather API key>", "location": "Richmond,US", "units": "imperial"}` (`units` can be `metric`). Without that file the bridge still runs, but the weather screen stays on "Waiting for weather". The bridge also sends the PC's local time, which sets the PyPortal's clock. Weather updates only arrive while the bridge is running, and a Claude Code hook starts the bridge.
- `host/start_bridge.sh`: start the bridge. Use `--stop` to stop it, or `--fg` to run it in the foreground. Log: `~/.claude/pyportal/bridge.log` (includes everything the PyPortal prints).
- `host/autostart.sh`: start the bridge when Windows starts, so the weather shows before you open Claude Code. `install` adds a systemd user service (`pyportal-bridge.service`, restarts the bridge if it exits) with linger on, and puts `pyportal-wsl-keepalive.vbs` in the Windows Startup folder. That script boots WSL at logon and keeps it running, because WSL shuts down an idle distro. `status` shows the service, and `uninstall` removes both.
- `tools/render_gifs.py`: renders the animations to `docs/animations/` on your computer, no PyPortal needed. It runs the real `device/claude_buddy.py` and draws it with Pillow. Run `python3 -m venv .venv && .venv/bin/pip install pillow` once, then `.venv/bin/python tools/render_gifs.py` (add scene names to render just those). Re-run it after changing an animation.
- `pyportal_backup_*/`: the original device contents. It includes `secrets.py` (Wi-Fi password and API key), so don't commit or share it.

## Buddy states
GIFs of every state are in [docs/animations](docs/animations/README.md).

<img src="docs/animations/bash.gif" width="240"> <img src="docs/animations/thinking.gif" width="240"> <img src="docs/animations/permission.gif" width="240">

| State | Trigger | Animation |
|---|---|---|
| Hello | session start | waving |
| Thinking | prompt submitted / between tools | hand on chin; bubble cycles ... ? cog; light bulb when it starts a tool |
| Reading | Read, Grep, Glob | eyes scan a page |
| Editing / Planning | Edit, Write / TodoWrite | writes the page with a pencil; full pages slide away |
| Running | Bash | types the real command on a keyboard; output scrolls in |
| Browsing | WebFetch, WebSearch | spinning globe |
| Delegating | Agent / Task | bouncing mini-buddies |
| Needs you! | permission prompt | hops, flaps arms, waves a `!` sign, flashes yellow, NeoPixel blinks |
| Your turn | idle notification | `?` |
| All done | Stop | happy face, sparkles |
| Goodnight | session end | zzz |
| Break time | 2+ sessions, all idle | mini buddies (one per session) chat around a water cooler; bubbles glug, a drip falls, one sips from a cup |
| Listening | Spotify playing, Claude idle | headphones, swaying, floating notes, song + artist |

## Multiple sessions
The bridge tracks every Claude Code session and shows one at a time:
- **Priority**: needs approval > finished but not yet shown > waiting for your reply > working > idle. A higher-priority session takes the screen straight away.
- **Hold**: a session keeps the screen for at least 5 s before another session of equal priority can take over. A finished session shows "All done" for 10 s before it counts as seen.
- **Dots**: with more than one live session, the header shows one dot per session (yellow = needs you, green = done, white = your turn, blue = working, grey = idle). The bigger dot is the session on screen.

- **Water cooler**: when two or more sessions are all idle (and each one's "All done" has been shown), the screen shows them on a break at a water cooler. The weather takes over 3 minutes after the last activity, as with a single session.
- **Tap to switch**: tap the screen to show the next session (in dot order). The choice lasts 30 s, every tap restarts the timer, and the footer counts down (`manual 0:25`). After that, automatic mode takes over again. During an override, a permission prompt in another session doesn't take the screen: it shows as a yellow dot, and the NeoPixel blinks yellow. Taps are ignored on the weather and Spotify screens, and when only one session is live.

Tune `MIN_HOLD`, `DONE_HOLD`, `LIVE_FOR` and `OVERRIDE` in `host/pyportal_bridge.py`.

<img src="docs/animations/sessions.gif" width="240"> <img src="docs/animations/tap.gif" width="240"> <img src="docs/animations/cooler.gif" width="240">

## OpenCode
`host/opencode-plugin/index.ts` is an OpenCode server plugin. It listens to OpenCode's event stream and appends the same lines as the Claude Code hook to `~/.claude/pyportal/events.jsonl`, so the bridge treats OpenCode sessions like Claude Code ones (they get their own dots, and both tools can run at once). Load it from `~/.config/opencode/opencode.json`:

```jsonc
{
  "plugins": ["/home/<you>/personal_projects/claude_desktop_buddy/host/opencode-plugin"]
}
```

OpenCode reloads plugins when the config is saved. The plugin has no dependencies.

| OpenCode event | Buddy state |
|---|---|
| `session.created` | Hello |
| `session.execution.started` | Thinking |
| `session.tool.called` | the tool's animation (`read`, `shell`, `edit`, `subagent`, ... map to Read, Bash, Edit, Agent, ...) |
| `permission.asked` | Needs you! |
| `form.created` (a question) | Your turn |
| `session.execution.succeeded` / `failed` / `interrupted` | All done |
| `session.compaction.started` | Compacting |
| `session.deleted` / `archived` | Goodnight |

Differences from Claude Code:
- Subagents run in child sessions in OpenCode. They don't get their own dot: the parent shows "Agent ...", and a subagent's permission prompt or question shows on the parent as "OK? WebFetch example.com".
- After you answer a permission prompt, the buddy goes back to the tool that was waiting, not to Thinking.
- OpenCode has no "idle for a minute" notification, so a finished session shows "All done" and never "Your turn".

To remove it, delete the entry from `plugins`.

## Restore the original weather-only app
Copy `pyportal_backup_*/code.py` back onto the CIRCUITPY drive. That app uses Wi-Fi and `secrets.py` again.

## Undo the hooks
Restore `~/.claude/settings.json.bak-pyportal`, or delete the `pyportal_hook.py` entries under `"hooks"`.
