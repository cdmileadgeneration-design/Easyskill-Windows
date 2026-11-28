Mac Agent Bundle — Invisible, zero interaction, boot/start-at-login
====================================================================

This folder is a self-contained Mac agent bundle. It runs from a hidden folder,
never asks the user anything, and keeps running until logout, sleep, or kill.

Behavior
--------

- No prompts. No dialogs. No terminal asks for the dashboard name unless you
  explicitly pass one.
- By default, the dashboard machine name is fixed inside the bundle config.
- It starts at login through a LaunchAgent, and launchd restarts it if it exits.
- It keeps an outbox so short network drops do not lose events.
- Screenshots are taken every 2 minutes, downscaled to a 1920-wide JPEG, then
  encrypted and base64-encoded.
- It also sends usage segments, idle events, website history, file activity,
  USB connect/disconnect, process/network snapshots, and system start/shutdown
  heuristics.

Where it lives on the Mac
-------------------------

After install, the bundle lives hidden here:

  ~/Library/Application Support/.easyskill-agent/

The logs, outbox, and state files also live there:

  ~/Library/Application Support/.easyskill-agent/agent.log
  ~/Library/Application Support/.easyskill-agent/state/

The launchd agent lives here:

  ~/Library/LaunchAgents/com.easyskill.agent.plist

The plist starts the bundle at login using the included run.sh wrapper and
keeps it alive.

Dashboard and agent key
-----------------------

- Dashboard URL in the bundle config: http://3.111.38.240/
- Agent key in the bundle config: 6138abd7e31445f9e99c4a5087517fc1869699d2128b04b78cd18381506545

Install on the Mac
------------------

From Terminal, cd into this folder and run:

  chmod +x install.sh
  ./install.sh

Or pass a dashboard name to bake into the installed bundle:

  ./install.sh --name "Office-MBP"

That copies the bundle into the hidden folder and installs the LaunchAgent.
The agent starts at the next login if launchd is available, and it keeps the
hidden folder for logs and state.

Run in the foreground for testing
---------------------------------

  ./run.sh
  ./run.sh --name "Office-MBP"

That starts the bundle in the foreground with no prompts.

Run in the background manually
-------------------------------

  ./start-bg.sh
  ./start-bg.sh --name "Office-MBP"

That starts it in the background and writes the pid into the hidden state folder.

Stop the background agent manually
----------------------------------

  ./stop-bg.sh

That reads the pid from the hidden state folder and stops it.

Uninstall
---------

  ./uninstall.sh

That removes the hidden bundle folder and the LaunchAgent, and unloads the agent
if launchd is available.

macOS caveats
-------------

- The bundle is not signed. macOS may restrict what an unsigned app can do in the
  background. Screenshots and foreground-app tracking usually need screen recording
  and accessibility permission, and this install does not automatically grant them.
- This is a user-space agent. It is not a kernel extension, not a root daemon, and
  not invisible in the OS sense. "Invisible" here means no UI, no prompts, hidden
  install folder, and hidden logs. It does not mean undetectable by someone
  inspecting launchd, processes, or filesystem artifacts.
- The agent keeps running until logout, sleep, or kill. If it is killed, launchd
  restarts it next login through the LaunchAgent; the outbox replays unsent events.
