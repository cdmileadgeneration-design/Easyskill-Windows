macOS Agent — invisible, zero interaction, boot-started
========================================================

Design
------

- The agent is a single user-space script bundle that runs from a hidden folder
  and never asks the user anything.
- It starts at macOS login through a LaunchAgent, not at system boot, because
  screenshots and foreground-app tracking require the user session.
- It keeps running until logout, sleep, or kill, and launchd restarts it on
  exit.

What changes from the existing mac-deploy bundle
-------------------------------------------------

- No interactive prompt. The Mac name on the dashboard is fixed in the bundle
  config rather than requested at startup.
- Default screenshot dir is hidden under the user home Library, not the system
  temp folder.
- Logs go to an obscured hidden file path under the user home Library.
- Outbox and state files are in a hidden folder.
- The install script silently creates the LaunchAgent and loads it.

Files added/changed in this step
--------------------------------

- agent/mac-deploy/index.js
- agent/mac-deploy/run.sh
- agent/mac-deploy/start-bg.sh
- agent/mac-deploy/stop-bg.sh
- agent/mac-deploy/install.sh
- agent/mac-deploy/uninstall.sh
- agent/mac-deploy/screenshot-maxwidth.txt
- agent/mac-deploy/README.txt
- agent/mac-deploy/package.json
- agent/mac-deploy/monitors/macos/*
- agent/mac-deploy/monitors/macos.js

Important macOS notes
--------------------

- This is a user-space agent. It is not a kernel extension, not a root daemon,
  and not signed.
- macOS may constrain background activity and may not honor hidden windows,
  invisible icon badges, or complete process invisibility in all cases.
- Screenshots and foreground-app polling require screen recording and
  accessibility permission. This design does not provision those permissions
  automatically; that is a macOS security boundary, not an agent bug.
- "Invisible" here means no UI, no prompts, hidden install folder, and
  hidden logs. It does not mean undetectable by someone inspecting launchd,
  processes, or filesystem artifacts.

Implementation
--------------

The bundle is still Node + shell. The invisible behavior is achieved by:
  - removing the readline prompt
  - fixing the machine name in the bundle config
  - hiding the install folder and log/outbox paths
  - installing a LaunchAgent that starts at login
  - keeping the outbox so short network outages do not lose data

Follow-ups not included here
----------------------------

- Hidden bundle folder and hidden logs are obfuscation-lite; they are not
  stealth. Full stealth is out of scope for this repo.
- A watchdog wrapper and locked uninstall are separate follow-ups.
