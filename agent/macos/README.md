# easyskill macOS Agent

ManicTime-style monitoring agent for employee Macs: screenshots every 2
minutes, active-window/app tracking, browser history, file/USB activity, and
screen lock/unlock — with self-healing that survives crashes, logouts and
reboots, and Screen Recording permission tracking that shows up on the
dashboard the moment an employee revokes it.

## Install (employee Mac)

From the extracted `agent/` folder (install.sh sits at its top level):

```bash
sudo ./install.sh --server http://YOUR-SERVER/ --key YOUR_AGENT_KEY
```

Options: `--machine NAME` (defaults to the Mac's computer name),
`--interval SECONDS` (default **120** = 2-minute screenshots),
`--uninstall` (removes everything).

Requirements: Node.js 14+ (`brew install node`). Xcode Command Line Tools are
optional — without them you skip the automatic permission prompt and grant
Screen Recording manually (see below).

### First-run permission grant (once per Mac)

The agent needs four macOS privacy grants — each one unlocks a dashboard
panel. Without them you only see file activity (which needs no permission).

| Grant | System Settings path | Unlocks |
|---|---|---|
| **Accessibility** | Privacy & Security → Accessibility → add/enable the agent (`node` or terminal) | window titles in application usage; app name falls back to `lsappinfo` without it |
| **Full Disk Access** | Privacy & Security → Full Disk Access → add/enable the agent | Safari history (`~/Library/Safari` is TCC-hidden otherwise) |
| **Screen & System Audio Recording** | Privacy & Security → Screen & System Audio Recording | screenshots (installer opens this pane) |
| **Automation** | prompted on first tab poll: "…wants to control Safari/Google Chrome" — accept, or enable under Privacy & Security → Automation | live open-tab collection (Safari + Chrome) |

If a grant is missing or later revoked, the agent posts a `system_events`
row the dashboard already shows: `accessibility_permission_denied/granted`,
`full_disk_access_denied/granted`, `automation_permission_denied/granted`,
`screenshot_permission_revoked/granted`.

Apple does not permit MDM to force-allow Screen Recording (PPPC supports
Deny only for it), so this one human click is unavoidable — the agent then
makes the grant **tamper-evident**: any revocation is detected on the next
capture and posted as `screenshot_permission_revoked` within 2 minutes.

## Self-healing ("never die") — three layers

| Layer | Mechanism | Restarts when |
|---|---|---|
| 1. Root daemon | `/Library/LaunchDaemons/com.easyskill.supervisor.plist` (`RunAtLoad` + `KeepAlive`) | machine boots; supervisor crashes (10s throttle) |
| 2. Session watchdog | `supervisor-macos.js` reconciles every 10s: finds the console GUI user (`stat -f%u /dev/console` + `who` + `launchctl print gui/<uid>`), bootstraps `com.easyskill.agent` into their `gui/<uid>` domain | agent missing/killed, user switched, agent of a stale session |
| 3. Per-user LaunchAgent | `~/Library/LaunchAgents/com.easyskill.agent.plist` (`RunAtLoad` + `KeepAlive`, `LimitLoadToSessionType=Aqua`) | agent exits/crashes for any reason (5s throttle) |

Agents only run inside a real desktop session (`Aqua`), because window titles
and `screencapture` don't exist in SSH or root-daemon context. Events are
buffered locally (`state/`, up to 50k rows) while offline and flushed on
reconnect.

## What gets collected

- **Screenshots** — every 2 min (`config.json → screenshotInterval`), max
  1920px, JPEG q70, AES-256-CBC encrypted (same scheme as Windows; server
  decrypts with `scrypt(hostname+username, "monitoring-salt")`).
- **Active window** — AppleScript frontmost app + `ioreg` idle time →
  `activity_logs`.
- **Browser history** — Chrome/Safari/Firefox SQLite (read-only copy via
  `sql.js`) → `website_logs`.
- **System** — CPU/disk/memory/network + lock/unlock + permission events →
  `system_logs`.
- **USB / files** — `system_profiler` diff + `fswatch` → `usb_logs` /
  `file_logs`.

## Permission events (dashboard)

| event_type | Meaning |
|---|---|
| `screenshot_permission_granted` | Employee re-enabled Screen Recording (recovery observed) |
| `screenshot_permission_revoked` | Employee turned it off — detected by capture ground truth (no file from `screencapture`), emitted once per transition |
| `screen_locked` / `screen_unlocked` | 10s `notifyutil` poll of `com.apple.screenIsLocked` |

## Files & logs

```
/usr/local/lib/easyskill-agent/            # install target (root:wheel)
  monitor.js  lib.js  supervisor-macos.js  # entry points
  monitors/                                # activity/screenshot/website/system/usb/file/session
  macos/                                   # plists, launch wrappers, preflight, install/uninstall
  config.json                              # server/key/machine/interval
  state/agent-*.log                        # agent log (1777 - each user writes own)
  state/supervisor.log                     # supervisor reconcile log
  state/agent-outbox.json                  # offline event buffer
/Library/LaunchDaemons/com.easyskill.supervisor.plist
~/Library/LaunchAgents/com.easyskill.agent.plist
```

Tail a log: `tail -f /usr/local/lib/easyskill-agent/state/agent-*.log`

## Uninstall

```bash
sudo ./uninstall.sh      # or: sudo ./install.sh --uninstall
```

Removes **everything, both agent generations**:
- current: `com.easyskill.supervisor` LaunchDaemon, `/usr/local/lib/easyskill-agent`,
  per-user `com.easyskill.agent` LaunchAgents
- legacy (old mac-deploy install): `com.easyskill.guard` daemon,
  old `~/Library/Application Support/.easyskill-agent/` binary + watchdog,
  `/Library/Application Support/.easyskill-agent/`, old LaunchAgent plists,
  running `mac-easyskill-agent` processes

`install.sh` runs `uninstall.sh --legacy-only` automatically first, so
upgrading over an old install takes over the shared `com.easyskill.agent`
label cleanly (the old guard daemon can no longer resurrect the old binary).

Server-side history is untouched.

## Troubleshooting

**First step, always:**
```bash
sudo bash /usr/local/lib/easyskill-agent/macos/doctor.sh
```
It checks Node, files, bundled dependencies, config, server reachability, the
agent key (live heartbeat), both launchd services, processes, and tails the
logs — printing PASS/FAIL per item and a verdict with the exact fix order.

| Symptom | Check |
|---|---|
| Mac absent from dashboard | `tail state/agent-*.log` for `server … status`; verify `config.json` key matches server `AGENT_KEY`; `curl -H "X-Agent-Key: KEY" http://SERVER/api/agent/heartbeat` should return 200, not 401 |
| Agent not running | `launchctl print system/com.easyskill.supervisor`; `launchctl print gui/$(id -u)/com.easyskill.agent` (as the employee); supervisor log shows start/FAILED lines |
| Screenshots missing, dashboard shows `screenshot_permission_revoked` | Re-grant Screen Recording (installer reopens the pane: re-run `install.sh` or open the setting manually) |
| Empty window titles | Grant Accessibility / accept the System Events prompt |
| Node not found | `brew install node` — wrappers search `/usr/local/bin`, `/opt/homebrew/bin`, `/usr/bin` |
| Upgrade after changing agent files | Re-run `sudo ./install.sh --server … --key …` (keeps existing config if flags omitted) |

## Server-side (already live)

- `POST /api/agent/heartbeat|events|screenshot` — `X-Agent-Key` auth,
  heartbeat reports `platform: "darwin"` so the dashboard tags the OS.
- Rate limits: 1200 events/min/IP, 120 screenshots/min/IP — a 120-second
  cadence leaves comfortable headroom.
