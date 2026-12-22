Mac Agent — Invisible, zero interaction, login-started, self-healing, signed single binary
===========================================================================================

This folder is a self-contained macOS agent project. The final delivery artifact
is a single signed Mach-O executable, not a folder of scripts and node_modules.

What is new in 3.2.0 (screenshots enabled)
------------------------------------------

- Screenshots are ON by default. Every 2 minutes the agent captures the
  screen, encrypts it, spools it to disk, and uploads it to the dashboard —
  the same cadence as the Windows agent. The installer now asks for Screen
  Recording permission once at install time; an MDM TCC profile makes the
  grant non-revocable. Set EASYSKILL_SCREENSHOTS=0 to disable capture.
- Fixed regex bugs in system-monitor.js that broke process and network
  parsing (double-escaped backslashes in split() and match() patterns).
- Guard daemon bumped to v3.2.0.

What is new in 3.1.0 (no screenshots, terminal commands)
---------------------------------------------------------

- Screenshots were OFF on macOS pending the Mosyle privacy profile. They are
  now enabled by default (see 3.2.0 above).
- Terminal commands are recorded. Each command becomes a system_events row with
  event_type "terminal_command" and event_data {command, shell, source,
  started_at}. Two sources are read: shell history files (~/.zsh_history,
  ~/.bash_history, fish, and zsh/bash per-session files) for what was typed, and
  the process table for what is running right now (python train.py, npm run
  dev, ssh host). Only commands typed after the agent starts are sent.
- The dashboard shows those rows in the System lane as "Terminal Command" with
  the command itself in the tooltip.
- The installer now proves the LaunchAgent is running before it finishes, and
  prints the launchd job plus the last log lines when it is not.
- `sudo ./install-system.sh --restart` re-registers and kickstarts the agent
  without reinstalling, for when it is installed but not reporting.
- A failed monitor-group load no longer kills the agent (which made launchd
  restart it every 10 s); the reason is written to health.json instead.

What is new in 3.0.0 (the hardened build)
-----------------------------------------

- Screenshots are persistent. Every capture is encrypted and written to a
  spool folder on disk before the upload starts, and is deleted only after the
  server confirms it. A network outage, agent crash, logout or reboot no longer
  loses queued screenshots; the agent keeps capturing every 2 minutes and the
  spool drains in order when the server is reachable again.
- The guard repairs instead of just restarts. It keeps a root-only copy of the
  executable and both launchd plists, compares the installed executable with a
  SHA-256 checksum recorded at install, and puts the originals back if either
  was deleted or changed.
- The agent reports health to disk every 30 s. If that file stops updating, the
  guard kickstarts the agent - which covers a process that is alive but wedged,
  something launchd's KeepAlive cannot see.
- The agent supervises its own monitors: a window poll or capture loop that
  stalls is restarted from inside the process.
- `sudo ./install-system.sh --status` prints the version, guard state, agent
  state, health age and number of screenshots waiting on disk.

What you get here
-----------------

- The source bundle that builds the single executable.
- The macOS build helper that produces a single Mach-O executable from the
  mac-deploy source.
- The signing helper that can sign the executable and, optionally, submit it for
  notarization and staple the ticket.
- The install/uninstall helpers that place the single executable into a hidden
  folder and set up a LaunchAgent so the agent starts at login.

The single executable
---------------------

Prebuilt artifacts (already in this repo):

  agent/mac-deploy/dist/mac-easyskill-agent-arm64   Apple Silicon
  agent/mac-deploy/dist/mac-easyskill-agent-x64     Intel

Both are single Mach-O executables with the agent source, dashboard URL, and
agent key embedded. That executable is the agent. When run on a Mac, it:

- starts with no prompts and no user interaction
- uses the embedded dashboard URL and agent key
- can be given an explicit dashboard name with --name, otherwise it uses the
  embedded default
- sends usage segments, idle events, screenshots every 2 minutes (downscaled,
  encrypted, base64-encoded), website history, file activity, USB
  connect/disconnect, process/network snapshots, terminal commands, and system
  start/shutdown heuristics
- keeps an outbox so short network drops do not lose events
- keeps a persistent screenshot spool, so undelivered screenshots survive
  restarts and outages instead of being lost with the process
- writes logs, outbox, spool and state into the hidden folder under the user home
  Library

Self-install on first run
-------------------------

Running the downloaded executable once is enough, no separate install step:

  ./mac-easyskill-agent-x64 --name "My MacBook"

On first run it copies itself into the hidden folder below, writes its
LaunchAgent (RunAtLoad + KeepAlive, so launchd restarts it if it is stopped),
registers it, and exits. launchd then runs the installed copy, so the folder you
downloaded it into can be deleted without stopping reporting - the same way the
Windows deploy behaves. Re-running the download simply re-installs and
re-registers the agent. Pass --no-install to run in place without installing.

Hidden install location
-----------------------

After install, the executable lives hidden here:

  ~/Library/Application Support/.easyskill-agent/mac-easyskill-agent

Logs and state:

  ~/Library/Application Support/.easyskill-agent/agent.log
  ~/Library/Application Support/.easyskill-agent/state/

LaunchAgent:

  ~/Library/LaunchAgents/com.easyskill.agent.plist

Dashboard and agent key
-----------------------

- Dashboard URL embedded in the executable: http://3.111.38.240/
- Agent key embedded in the executable: 6138abd7e31445f9e92c04a55087517fc1869699d2128b04b78cd18381506545

How the binary was produced
---------------------------

The executable is a Node SEA binary: the agent is bundled to one CommonJS file,
packed into a SEA blob, and injected into the official macOS Node binary that
matches the build Node version:

  npx esbuild mac-agent.js --bundle --platform=node --format=cjs \
    --target=node20 --outfile=.build/bundle.cjs
  node --experimental-sea-config sea-config.json
  cp <macos-node-bin> dist/mac-easyskill-agent-arm64
  npx postject dist/mac-easyskill-agent-arm64 NODE_SEA_BLOB .build/sea-prep.blob \
    --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2 \
    --macho-segment-name NODE_SEA

That runs on any OS, because postject only rewrites the Mach-O file. Use the
same Node version for the blob and the macOS runtime, and repeat per arch.

./mac-build.sh still works on a Mac and does the same thing with the local
Node binary, producing dist/mac-easyskill-agent.

Signing and notarization
-------------------------

After the build, sign and optionally notarize the executable with:

  ./build-macos.sh --sign
  ./build-macos.sh --sign --notarize

The signing helper:

- signs the installed hidden bundle executable and the companion scripts with
  codesign using a Developer ID Application identity from the keychain
- can submit the signed executable for notarization with xcrun notarytool
- can staple the notarization ticket with xcrun stapler
- stops safely if the hidden bundle is not installed or if no signing identity
  or Apple credentials are available

Credentials are not hard-coded. The signing identity and Apple credentials are
passed as env vars:

- MAC_SIGN_IDENTITY
- AC_APPLE_ID, AC_TEAM_ID, AC_PASSWORD

First run on the Mac (signing required)
---------------------------------------

The prebuilt binaries are unsigned, because the SEA injection strips the
signature that shipped with the Node runtime. Apple Silicon macOS refuses to
exec unsigned code, so sign the file once after copying it over:

  chmod +x mac-easyskill-agent-arm64
  xattr -d com.apple.quarantine mac-easyskill-agent-arm64 2>/dev/null
  codesign --force --sign - mac-easyskill-agent-arm64

That is an ad-hoc signature (local, no Apple account). It is enough to run the
agent on your own Macs. For distribution to other people's Macs without
Gatekeeper warnings, sign with a Developer ID and notarize using
build-macos.sh instead.

install.sh does this ad-hoc signing step automatically on the installed copy,
so installing and running through the installer needs no extra commands.

Install on the Mac
------------------

Put the matching binary next to install.sh on the Mac (keep the arch name), then
from Terminal in that folder run:

  chmod +x install.sh
  ./install.sh

Or pass a dashboard name to bake into the installed executable:

  ./install.sh --name "Office-MBP"

That installs the hidden folder, installs the LaunchAgent, drops the watchdog
wrapper, and writes the locked uninstall token. The agent starts at the next
login if launchd is available, and the watchdog keeps the executable alive.

Run for testing
---------------

  ./run.sh
  ./run.sh --name "Office-MBP"

That runs the source bundle in the foreground with no prompts.

Run in the background manually
-------------------------------

  ./start-bg.sh
  ./start-bg.sh --name "Office-MBP"

Stop the background agent manually
----------------------------------

  ./stop-bg.sh

Uninstall
---------

  ./uninstall.sh

That verifies the hidden uninstall token, unloads the LaunchAgent if launchd is
available, stops the watchdog and agent, and removes the hidden folder.

Managed company Macs (employee cannot switch it off)
----------------------------------------------------

install.sh and the self-installing binary both live in the employee's home
folder, so a logged-in employee can toggle the agent off in
System Settings > General > Login Items & Extensions > "Allow in the
Background". install-system.sh closes that hole without hiding anything.

  sudo ./install-system.sh --name "MacBook-AH-014"

What it does:

- installs the executable into a root-owned folder
  (/Library/Application Support/.easyskill-agent), so it cannot be replaced or
deleted without an administrator password
- runs the agent from the user's GUI session via a root-owned LaunchAgent, so
  screen capture and window tracking still see the desktop
- installs a root LaunchDaemon, com.easyskill.guard, that every 15 s clears a
  disabled override, re-bootstraps the agent if the employee switched it off,
  restores the executable and plists from a root-only backup if they were
  deleted or altered, and kickstarts the agent if its health file stops being
  written (alive but hung)
- asks for Screen Recording permission once, right then, while the installer is
  still running: it opens System Settings > Privacy & Security > Screen
  Recording, waits up to 180 s for the switch, and confirms with a real capture
  (set EASYSKILL_PERMISSION_WAIT to change the wait). Nothing re-prompts later
- writes an uninstall token readable only by root

To roll the agent out from an MDM with nobody at the keyboard:

  sudo ./install-system.sh --mdm --name "$(scutil --get ComputerName)"

--mdm skips the Screen Recording step and its 180 s wait, because the MDM
privacy profile has to be delivered first and is what grants the permission.
The installer also keeps the signature the build shipped with rather than
re-signing on each Mac, so the profile's code requirement keeps matching. See
mdm/README.md for the order and for the two profiles the ad-hoc Intel and Apple
silicon builds need.

That install has two log files instead of one, because the executable lives in a
root-owned folder the employee cannot write to:

  /Users/<user>/Library/Logs/easyskill-agent.log   agent output
  /Library/Application Support/.easyskill-agent/guard.log   guard corrections

If the switch was missed, repeat only that step (no reinstall, no restart):

  sudo ./install-system.sh --permissions-only

When the dashboard shows the Mac but no activity or screenshots, run the
self-test. It checks each layer as the installed agent's own identity and prints
one PASS/FAIL line per layer (screen capture, System Events, lsappinfo fallback,
heartbeat, event upload, screenshot upload):

  sudo ./install-system.sh --selftest

It changes nothing and leaves no process running. The test event it inserts is
named "easyskill-agent-selftest" and its screenshot has reason "selftest", so it
is easy to spot and delete.

Screenshot cadence is 120 s (screenshotInterval in the bundled config), matching
the every-2-minute schedule on macOS. The Windows agent keeps its 60 s cadence.
Screenshots are enabled by default; set EASYSKILL_SCREENSHOTS=0 to disable.

Check the installed agent at any time without changing anything:

  sudo ./install-system.sh --status

It prints the agent version, whether the guard and the per-user agent are
running, how long ago the agent last wrote its health file, and how many
screenshots are queued on disk. Queued shots are encrypted, so the spool holds
no readable screen content.

Uninstall (needs the token):

  sudo ./install-system.sh --uninstall --token "$(sudo cat \
    '/Library/Application Support/.easyskill-agent/.uninstall-token')"

Enforcing it properly with MDM
-------------------------------

On top of the guard, deploy a configuration profile through an MDM (Jamf,
Mosyle, Kandji, Fleet, Intune). An MDM is a service, not a file, and the Macs
must be supervised first: macOS ignores these payloads when a .mobileconfig is
installed by hand. Generate the real profile on a managed Mac with

  cd mdm && sudo ./build-profile.sh --out easyskill-agent.mobileconfig

The result contains:

- com.apple.servicemanagement matching the label com.easyskill.agent, which
  tags the login item as managed on macOS 13+ (where macOS lists it at all; the
  root guard is what actually keeps the agent running)
- a TCC policy granting ScreenCapture and Accessibility, so those permissions
  cannot be revoked by the employee
- PayloadRemovalDisallowed, so the profile cannot be removed from the Mac

mdm/easyskill-agent.mobileconfig in the repo is only a template: its
CodeRequirement is a placeholder, because the real value comes from codesign on
the Mac. Run mdm/build-profile.sh there to produce the uploadable profile, then
check it on the Mac with `sudo ./verify-profile.sh`. mdm/README.md walks through
enrolment, upload, verification, and the need to regenerate after each agent
upgrade.

This repo cannot push the profile itself: it holds no MDM credentials, and the
payloads are ignored unless a device management service installs them on
supervised Macs.

Limits, stated plainly: the guard and the MDM profile stop an ordinary
employee. Someone with an administrator password can still boot out the
daemons and delete the root-owned folder, and anyone can boot into Recovery.
Only a supervised, MDM-enrolled Mac (enforced enrolment, activation lock,
Recovery locked) makes removal impossible. The agent is never hidden: the item
stays listed in Settings and every correction the guard makes is written to
/Library/Application Support/.easyskill-agent/guard.log.

macOS caveats
-------------

- The executable is not signed unless you run the signing helper with a real
  Apple Developer identity. Without signing and notarization, a Mac that receives
  the executable may show quarantine or codesign noise.
- The executable is not a kernel extension, not a root daemon, and not
  undetectable. "Invisible" here means no UI, no prompts, hidden install folder,
  hidden logs, and a locked uninstall gate.
- Screenshots need Screen Recording permission, which macOS only lets the user
  grant in System Settings; no script can grant it without MDM. install.sh and
  install-system.sh therefore ask exactly once at install time (the
  --request-permissions flow in the agent) and verify it with a real capture.
  If the permission is later revoked, the switch in Settings is the fix, not a
  new prompt. Granting it through the MDM TCC payload skips the prompt entirely.
- Screen Recording is not the only grant involved. Window titles are read through
  System Events, which needs Automation (Privacy & Security > Automation) and
  Accessibility. Without them the AppleScript poll fails and only app names are
  recorded, through the lsappinfo fallback, which needs no permission at all.
  --selftest names exactly which of the three is missing.
- The agent runs in the user session. It starts at login through a LaunchAgent and
  keeps running until logout, sleep, or kill. launchd restarts it if it dies,
  and the guard restarts it if it hangs.
- Agent version 3.0.0 adds the persistent screenshot spool, the health file, the
  monitor supervisor, and the guard's integrity repair. It replaces 2.2.6.
- Agent version 2.2.5 adds --selftest and the lsappinfo fallback. Agents older
  than that record nothing at all when System Events is not allowed.
- Agent version 2.2.6 stops retrying screen capture while the permission is
  missing, so macOS cannot keep showing its dialog (see below).

Permission prompts: asked once, not every two minutes
-----------------------------------------------------

Screen Recording is asked exactly once, by the installer, and verified with a
real capture. After that the agent never opens System Settings itself.

The one thing that used to look like "it asks all the time" was the capture
loop: with the permission missing, every 2-minute capture is a new chance for
macOS to show its dialog. From 2.2.6 a denied capture pauses the capture loop
for 6 h, then 12 h, then 24 h, and the pause survives agent restarts. Nothing
is captured and nothing can prompt until the pause expires. Screenshots that
are already queued still upload during the pause - only capture stops. Running

  sudo ./install-system.sh --permissions-only

after the permission is granted clears the pause immediately; a successful
capture clears it too.

On macOS 15 (Sequoia) the dialog says "screen and audio" and comes back once a
month for screen-capturing apps. That recurring dialog is Apple's, not the
agent's: the agent records no audio at all. It can be suppressed permanently
only by the MDM TCC profile (mdm/), which also makes the grant unchangeable.

Can a standard user switch the permission off?
----------------------------------------------

Yes, on an unmanaged Mac: the Screen Recording switch is a per-user privacy
control, and macOS lets any user in that session turn it off without an admin
password. No script, daemon, watchdog or installer can prevent that; the guard
daemon can restart the agent, but it cannot re-grant TCC.

The only supported way to make the grant permanent and unrevocable is MDM:

  - push the TCC payload from mdm/ (ScreenCapture + Accessibility, Allowed)
  - PayloadRemovalDisallowed keeps it installed
  - the entry then shows in System Settings as managed/greyed out, and tapping
    the lock or toggle cannot remove it

Without MDM, the best achievable is: asked once at install, never asked again
during the day, and the agent logs a clear line plus pauses gracefully when an
employee revokes it.

If the permission is granted through MDM, do not run --permissions-only: there
is nothing to ask, and the profile already satisfies the capture check.
