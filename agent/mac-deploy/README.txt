Mac Agent — Invisible, zero interaction, login-started, self-healing, signed single binary
============================================================================================

This folder is a self-contained macOS agent project. The final delivery artifact
is a single signed Mach-O executable, not a folder of scripts and node_modules.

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
  connect/disconnect, process/network snapshots, and system start/shutdown
  heuristics
- keeps an outbox so short network drops do not lose events
- writes logs, outbox, and state into the hidden folder under the user home
  Library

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

macOS caveats
-------------

- The executable is not signed unless you run the signing helper with a real
  Apple Developer identity. Without signing and notarization, a Mac that receives
  the executable may show quarantine or codesign noise.
- The executable is not a kernel extension, not a root daemon, and not
  undetectable. "Invisible" here means no UI, no prompts, hidden install folder,
  hidden logs, and a locked uninstall gate.
- Screenshots and foreground-app tracking usually need screen recording and
  accessibility permission. This install does not automatically grant those
  permissions.
- The agent runs in the user session. It starts at login through a LaunchAgent and
  keeps running until logout, sleep, or kill. The watchdog restarts it if it dies.
