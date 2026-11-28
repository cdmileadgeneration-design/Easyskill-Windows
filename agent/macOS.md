macOS Agent — invisible, zero interaction, login-started, self-healing, signed single binary
=================================================================================================

Design
------

- The Mac agent is now delivered as a single signed macOS executable, not a
  folder of scripts and node_modules.
- The build helper creates that single executable from the mac-deploy source
  with Node SEA (Single Executable Application) + postject, the same approach
  the Windows agent already uses via tools/build.js.
- The installed hidden bundle is now a single executable inside the hidden
  install folder, with the companion install/uninstall/watchdog scripts kept
  beside it in the source tree so they can be signed too when the user wants a
  fully signed delivery.
- The agent starts at login through a LaunchAgent and keeps running until
  logout, sleep, or kill. A watchdog shell wrapper restarts the executable if it
  dies or is killed.
- Uninstall is gated behind a hidden token so a casual delete from Finder is not
  enough to remove the agent.

What this commit changes
------------------------

- agent/mac-deploy/mac-builder.js replaces the folder delivery with a single
  macOS executable build.
- agent/mac-deploy/mac-build.sh is the shell entry point that runs the Node
  builder and picks up the SEA blob + postject.
- agent/mac-deploy/build-macos.sh is updated to sign the resulting executable
  and, optionally, notarize and staple it.
- agent/mac-deploy/install.sh and agent/mac-deploy/uninstall.sh are updated to
  install the single executable instead of the folder of scripts.
- agent/mac-deploy/README.txt is updated to describe the single binary,
  signing, and notarization story.

What this does not do
---------------------

- It does not add a real Apple Developer identity, certificate, or notarization
  to this repo. Those still require a Mac with the right keychain and Apple
  account.
- It does not turn the agent into a kernel extension, a root daemon, or a
  stealth artifact. It is still a user-space executable that runs in the user
  session.
- It does not grant screen recording or accessibility permission. macOS still
  controls those.
- It does not make the agent undetectable by someone inspecting launchd,
  processes, or filesystem artifacts.

Build reality
-------------

- This build requires macOS and the Node SEA toolchain used by the Windows
  build. The Windows build already uses esbuild + postject in tools/build.js.
- The macOS single binary is built from agent/mac-deploy/mac-builder.js, not
  from the Windows tools/build.js, because the mac-deploy entry point is a
  self-contained bundle with its own config.
- If you run the build on Windows, you cannot produce a macOS Mach-O binary.
  You must run the build helper on a Mac.

Credentials needed before signing/notarization can actually work
----------------------------------------------------------------

- Apple Developer account (paid) with a Developer ID Application certificate.
- That certificate imported into the signing Mac's keychain.
- The keychain must be unlocked, and if signing is scripted, the keychain
  password or an unlocked session is required.
- For notarization: an Apple ID with access to App Store Connect, or an
  app-specific password for that account.
- For stapling: the same Mac, or a Mac with the stapler and network access to
  Apple's notarization service.

Build inputs and output
------------------------

- Source tree: agent/mac-deploy/
- Build helper: agent/mac-deploy/mac-build.sh
- Output: agent/mac-deploy/dist/mac-easyskill-agent (a Mach-O executable)
- Sign helper: agent/mac-deploy/build-macos.sh
- Installed location: ~/Library/Application Support/.easyskill-agent/mac-easyskill-agent

If you run mac-build.sh on a Mac with the right Node SEA toolchain, it produces
agent/mac-deploy/dist/mac-easyskill-agent. Then build-macos.sh can sign that
executable and, optionally, notarize and staple it. Then install.sh can install
the signed executable into the hidden folder.

Follow-ups not included here
----------------------------

- A macOS dev build is still possible from the mac-deploy source on a Mac; this
  commit does not include a fully wired macOS dev build script inside the repo
  because the toolchain is macOS-only.
- A stronger uninstall token than the hidden $RANDOM token is a follow-up.
- A signed installer app bundle instead of a single executable is a different
  packaging path.
