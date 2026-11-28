macOS Agent — invisible, zero interaction, boot/start-at-login, self-healing
============================================================================

Design
------

- The agent is a single user-space script bundle that runs from a hidden folder
  and never asks the user anything.
- It starts at macOS login through a LaunchAgent, not at system boot, because
  screenshots and foreground-app tracking require the user session.
- It keeps running until logout, sleep, or kill. LaunchAgent KeepAlive restarts
  it on exit at next login.
- A separate watchdog shell wrapper is the "self-healing" layer: if the agent
  process dies or is killed, the watchdog restarts it. The watchdog itself is
  launched as a separate background process from the same hidden install.
- Uninstall is gated behind a hidden token. The uninstall script refuses to run
  unless the bundle folder still exists and the wrapper can verify the installed
  token, so a casual delete from Finder is not enough to remove the agent.

What changes from the previous invisibility commit
--------------------------------------------------

- Added agent/mac-deploy/watchdog.sh
- Added agent/mac-deploy/install.sh changes to also drop the watchdog wrapper
  and a locked/unreadable uninstall token
- Added agent/mac-deploy/uninstall.sh changes to verify the token before
  removing anything
- Updated agent/mac-deploy/README.txt with the watchdog + locked uninstall story
- Updated agent/mac-deploy/index.js so the outbox and logs still match the
  hidden location, and so the watchdog can restart that exact path

Important macOS notes
--------------------

- This is a user-space agent. It is not a kernel extension, not a root daemon,
  and not signed.
- macOS may constrain background activity and may not honor hidden windows,
  invisible icon badges, or complete process invisibility in all cases.
- Screenshots and foreground-app polling require screen recording and
  accessibility permission. This design does not provision those permissions
  automatically; that is a macOS security boundary, not an agent bug.
- "Invisible" here means no UI, no prompts, hidden install folder, hidden logs,
  and a locked uninstall gate. It does not mean undetectable by someone
  inspecting launchd, processes, or filesystem artifacts.
- The watchdog is self-healing in the ordinary launchd sense: keep the process
  alive and restart on exit. It is not a kernel-level persistence mechanism.

Following-up not included here
------------------------------

- A password-protected / device-bound uninstall gate is a follow-up if you want
  stronger than a hidden token.
- A macOS single-binary build (esbuild SEA on macOS) is a separate follow-up.
- If you want this delivered from the shared agent/ folder instead of
  agent/mac-deploy/, that is a packaging decision, not a behavior change.
