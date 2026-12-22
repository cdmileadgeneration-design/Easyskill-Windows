# Locking the agent with MDM

An MDM is a service you enrol Macs into, not a file you can check into this repo.
What this folder gives you is the piece that actually does the locking: a
configuration profile that makes the agent's Screen Recording permission
non-revocable, and tags its background item as managed.

Two facts worth stating before you start:

1. **A double-clicked `.mobileconfig` does nothing.** macOS only honours these
   two payloads when a device management service installs them. Apple's schema
   marks both `com.apple.TCC.configuration-profile-policy` and
   `com.apple.servicemanagement` as `allowmanualinstall: false` and
   `userapprovedmdm: true`.
2. **The Macs must be supervised.** On macOS 11 or later a Mac becomes
   supervised when it enrols in the MDM through profile-based (or account-driven)
   **Device** Enrollment. No Apple Business organisation and no erase are
   required for that. Automated Device Enrollment through Apple Business is the
   stronger option, but not the only one.

This deployment uses **profile-based Device Enrollment without Apple Business**,
so there is no D-U-N-S verification and no wipe. The trade-offs are listed under
"Enrolling without Apple Business" below.

If a Mac is not enrolled at all, the root guard from `install-system.sh` is the
only enforcement: it turns the agent back on within about 15 seconds, but it
cannot re-grant Screen Recording once an employee revokes it.

## What the profile does

| Payload | Effect |
| --- | --- |
| `com.apple.TCC.configuration-profile-policy` | Grants Screen Recording and Accessibility for the agent binary. The entries become managed and the employee cannot switch them off |
| `com.apple.servicemanagement` | Matches the login item by label `com.easyskill.agent` and tags it managed, so macOS auto-enables and auto-allows it (macOS 13+) |
| `PayloadRemovalDisallowed` | The profile cannot be removed from the Mac |

The TCC entries identify the binary by **path**
(`/Library/Application Support/.easyskill-agent/mac-easyskill-agent`) and carry
the **code requirement** read from its signature, so a different binary placed
at that path does not inherit the grant.

## Generate the profile

Do this on a Mac that already has the agent installed, because the code
requirement must come from the exact signed build:

```sh
sudo /path/to/install-system.sh --name "MacBook-AH-014"
cd agent/mac-deploy/mdm
sudo ./build-profile.sh --out easyskill-agent.mobileconfig
```

It prints the code requirement it embedded and writes a profile you can upload.
Useful options:

```sh
./build-profile.sh --print-requirement        # just show the requirement
./build-profile.sh --org "Acme Ltd"           # name shown in System Settings
./build-profile.sh --binary ./dist/mac-easyskill-agent-x64
```

The script writes the TCC service entries as arrays with the lowercase `path`
identifier type required by Apple's schema. An earlier version of this script
wrote dictionaries with `Path`, which made macOS accept the profile and then
ignore the grant.

## Deploy it

1. **Have an MDM.** Jamf Pro, Mosyle, Kandji, Fleet or Microsoft Intune all
   deliver custom macOS profiles; use whichever the company already runs. It
   needs an Apple Push Notification certificate; an Apple Business connection is
   only needed for Automated Device Enrollment, not for profile enrollment.
   (This repo has no MDM credentials and cannot push anything for you.)
2. **Enrol the MacBooks with profile-based Device Enrollment** (see below) so
   they are supervised.
3. **Upload `easyskill-agent.mobileconfig`** as a custom macOS configuration
   profile, device (system) channel, scoped to the Mac group.
4. **Push it before the agent** on new machines, so nobody ever sees a Screen
   Recording prompt.
5. **Confirm it was delivered by the MDM**, not double-clicked.

## Rolling the agent out through the MDM

When nobody touches the Mac, the order is what makes it work:

1. Enrol the Mac and let it report in as supervised.
2. Deliver the privacy profile.
3. Deliver the agent last, as root, unattended:

   ```sh
   sudo ./install-system.sh --mdm --name "$(scutil --get ComputerName)"
   ```

`--mdm` skips the Screen Recording pane and its 180 s wait, so it is safe inside
an MDM script or package postinstall. The root guard starts itself, the per-user
agent starts at login, and the first capture lands about two minutes later. The
package needs `install-system.sh`, `guard.sh` and the matching
`mac-easyskill-agent-x64` / `-arm64` beside each other, as in the zip.

The installer keeps the signature the build shipped with instead of re-signing
on the Mac, because the profile pins that signature (see the next section). Run
the installer a second time and it repairs rather than re-enrols; it reuses the
existing install token.

Removal stays deliberate: the uninstall token is root-only, so a device can be
cleaned up from the MDM with

```sh
sudo ./install-system.sh --uninstall --token "$(sudo cat \"/Library/Application Support/.easyskill-agent/.uninstall-token\")"
```

## One command on the Mac

`setup-mac.sh` is the operator entry point for a single Mac:

```sh
sudo ./mdm/setup-mac.sh
```

It checks the MDM enrolment, confirms the privacy profile really arrived from
Mosyle, installs the agent (the `.pkg` in `dist/` if one was built, otherwise
`install-system.sh --mdm`), then waits for a real capture, a server-confirmed
upload and delivered activity events.

Exit codes: `0` verified, `3` privacy profile not delivered, `4` Mac not
enrolled, `5` installation failed, `6` installed but delivery unverified. It
stops at `3` on purpose rather than install an agent whose permission the user
can still revoke - that state looks healthy in the dashboard and is not.

Enrolment is the one step Apple does not let a script perform. Give the script
Mosyle's Device Enrollment profile (or its URL) and it opens it as the logged-in
user, then waits for the approval that must be clicked:

```sh
sudo ./mdm/setup-mac.sh --enroll ~/Downloads/mosyle-device-enrollment.mobileconfig
```

On the first Mac only, `--generate-profile` installs the agent and then runs
`build-profile.sh` to produce `dist/easyskill-agent.mobileconfig` for upload:

```sh
sudo ./mdm/setup-mac.sh --generate-profile
```

`--dry-run` prints the plan without changing anything, `--wait N` changes the
verification window (default 180 s), and `--pkg <path>` points at a specific
package.

## Build the installer package

The package carries everything the Mac needs, so the MDM does not have to run a
script from a share. Run this on a Mac, with the zip unpacked and the arch you
are shipping in `dist/`:

```sh
cd agent/mac-deploy/mdm
./build-pkg.sh --arch arm64      # or --arch x64
```

It writes `dist/easyskill-agent-3.0.0-arm64.pkg`, prints the SHA-256 and lists the
payload. The package installs three files under `/usr/local/easyskill`
(`mac-easyskill-agent-<arch>`, `guard.sh`, `install-system.sh`) and its
`postinstall` runs

```sh
/usr/local/easyskill/install-system.sh --mdm --name "$(scutil --get ComputerName)"
```

so the whole root install — binary, guard daemon, per-user LaunchAgent, repair
backup, install token — happens during package installation with no dialog. The
package's output goes to `/var/log/easyskill-pkg-install.log`; the agent and
guard logs are the usual two.

Upload it to Mosyle as a custom package, install as root, scoped to the same Mac
group as the privacy profile. One package per architecture: the Intel and Apple
silicon builds have different signatures, and the profile identifies the agent by
that signature.

Signing is optional but recommended for any Mac that enforces Gatekeeper
policies. Export a **Developer ID Installer** identity and pass it:

```sh
EASYSKILL_PKG_SIGN_ID="Developer ID Installer: Acme Ltd (TEAMID)" ./build-pkg.sh --arch arm64
```

Add `EASYSKILL_PKG_TIMESTAMP=1` to have Apple timestamp the signature (needs
network access at build time). `--dry-run` stages the payload and prints the
postinstall without calling `pkgbuild`, which is useful for checking a build
before it touches a Mac.

The package does not delete `/usr/local/easyskill` after installing, so
`--status`, `--selftest`, repair reinstalls and `--uninstall` still work on the
device. That costs one extra agent copy on disk (about 120 MB).

## Enrolling without Apple Business

In the MDM console, create a **Device Enrollment** (not User Enrollment)
invitation for the Mac and install it on the machine: the user approves it once
in System Settings, and the Mac reports in. Apple counts that enrollment as
supervision on macOS 11 and later, which is what makes the privacy payload
apply.

What that costs you:

- **The enrolment profile can be removed** by someone with a local admin
  account, unlike an Automated Device Enrollment profile. Set the MDM's
  "prevent removal" / `PayloadRemovalDisallowed` option on the enrolment profile
  if the plan exposes it, and keep employees on standard accounts. The agent's
  own profile already sets `PayloadRemovalDisallowed`.
- **Supervision does not survive a wipe.** Erasing the Mac, or reinstalling
  macOS, drops both the enrolment and the Screen Recording grant; re-enrol and
  reinstall the agent afterwards.
- **The Mac stays unsupervised until enrolment finishes.** Install the agent
  after the Mac has reported into the MDM, otherwise someone sees the Screen
  Recording prompt.

Automated Device Enrollment remains the upgrade path: it makes management
non-removable and surviving an erase. Moving a Mac that is already in use into
Apple Business requires an erase, so do it at the next hardware refresh unless
you need the stronger lock now.

## Verify

On a managed Mac, with `sudo`:

```sh
cd agent/mac-deploy/mdm
sudo ./verify-profile.sh
```

It checks four things: the binary signature, the installed profile and its two
payloads, that the agent job is running, and that a real screen capture
succeeds as the logged-in user.

Then look at the switches themselves:

- **Privacy & Security > Screen Recording** should show the agent as managed,
  with the toggle unavailable.
- **General > Login Items & Extensions** should show the agent as managed /
  greyed out, if macOS lists it there at all.

`verify-profile.sh` cannot read the greyed-out state, so that part is visual.

## Upgrading the agent

The profile identifies the agent by its signature. The agent is ad-hoc signed
(`codesign --force --sign -`), so the requirement is a `cdhash` that changes
whenever the binary changes. After shipping a new agent build:

```sh
sudo ./build-profile.sh --out easyskill-agent.mobileconfig
```

then re-upload and re-push. If you skip this, the old requirement stops matching
and macOS drops the permission again: screenshots pause and the switch becomes
user-editable.

A `cdhash` also differs between the Intel and Apple silicon builds, and a TCC
entry carries one requirement, so one uploaded profile covers one architecture.
Either generate both and scope them to matching Mac groups:

```sh
./build-profile.sh --binary ./dist/mac-easyskill-agent-x64   --out easyskill-agent-intel.mobileconfig
./build-profile.sh --binary ./dist/mac-easyskill-agent-arm64 --out easyskill-agent-apple.mobileconfig
```

or export a Developer ID Application identity and let both binaries share an
`anchor apple generic` requirement. The two-profile split works for a pilot; the
Developer ID route is the one that survives routine rebuilds without re-uploading.

Signing the agent with a real Developer ID certificate removes this chore. The
requirement then contains `anchor apple generic` and the team ID, which stays
valid across builds. `build-macos.sh --sign` does that, and `build-profile.sh`
picks it up automatically.

## What this does not lock

- **The running agent.** `com.apple.servicemanagement` only matches items macOS
  already tracks as login items. The agent is started by a LaunchAgent outside
  `~/Library/LaunchAgents`, so macOS may not list it in Login Items at all.
  Keeping it running is the root guard's job: it re-bootstraps the job and
  restores the files every 15 seconds. The MDM payload covers the case where the
  item *is* listed; it is not the primary enforcement here.
- **A local administrator.** Someone with an admin password can still
  `launchctl bootout` the guard, delete the root-owned folder, or remove the
  profile-based enrolment (which drops supervision and the TCC grant with it).
  Closing that needs Automated Device Enrollment, activation lock and Recovery
  lock on supervised hardware.
- **A revoked TCC entry in every edge case.** If the profile is removed by the
  MDM, the grant goes with it. `PayloadRemovalDisallowed` stops the employee
  from removing it, not the administrator of the MDM.

Nothing here is hidden: the agent stays visible in System Settings and the guard
writes every correction to
`/Library/Application Support/.easyskill-agent/guard.log`.
