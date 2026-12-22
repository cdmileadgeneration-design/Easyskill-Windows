# Mosyle Deployment Guide — Easyskill macOS Agent

This guide walks through deploying the hardened Easyskill agent to company Macs via Mosyle MDM.

---

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                     Mosyle MDM (Cloud)                      │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────────┐  │
│  │   Profiles    │  │    Scripts    │  │      Files       │  │
│  │  (TCC + SM)   │  │ (install +   │  │  (executable +   │  │
│  │              │  │   network)   │  │   guard.sh)      │  │
│  └──────┬───────┘  └──────┬───────┘  └────────┬─────────┘  │
└─────────┼─────────────────┼───────────────────┼────────────┘
          │                 │                   │
          ▼                 ▼                   ▼
┌─────────────────────────────────────────────────────────────┐
│                    Target Mac (supervised)                   │
│                                                             │
│  ┌─────────────────────────────────────────────────────┐   │
│  │              Root Guard Daemon                       │   │
│  │  • Checks every 10 seconds                           │   │
│  │  • Restores deleted/modified files                   │   │
│  │  • Restarts killed processes                         │   │
│  │  • Re-enables disabled launchd jobs                  │   │
│  │  • Reloads pf firewall rules                         │   │
│  └──────────────────────┬──────────────────────────────┘   │
│                         │                                   │
│  ┌──────────────────────▼──────────────────────────────┐   │
│  │              Agent (per-user LaunchAgent)             │   │
│  │  • Runs in user's GUI session                        │   │
│  │  • Ignores SIGTERM/SIGINT when installed             │   │
│  │  • Sends timeline data to dashboard                  │   │
│  └─────────────────────────────────────────────────────┘   │
│                                                             │
│  ┌─────────────────────────────────────────────────────┐   │
│  │              pf Firewall Rules                        │   │
│  │  • Allows traffic to 3.111.38.240                    │   │
│  │  • Reloaded every 15 minutes                         │   │
│  └─────────────────────────────────────────────────────┘   │
└─────────────────────────────────────────────────────────────┘
```

---

## What the Employee Cannot Do

| Attempt | Result |
|---------|--------|
| `kill -9 <agent-pid>` | Guard restarts within 10s |
| `launchctl bootout gui/$UID/com.easyskill.agent` | Guard re-bootstraps within 10s |
| `launchctl disable gui/$UID/com.easyskill.agent` | Guard re-enables every 10s |
| Toggle off in System Settings → Login Items | Guard re-enables within 10s |
| Delete `/Library/Application Support/.easyskill-agent/` | Guard restores from backup |
| Modify the agent executable | Guard restores from backup (SHA-256 verified) |
| Modify LaunchAgent plist | Guard restores from backup (byte-compare) |
| Block `3.111.38.240` in pf firewall | Rules reload every 15 min |
| Revoke Accessibility/Screen Recording | MDM TCC profile re-grants (non-revocable) |
| Uninstall | Requires root + uninstall token |

---

## Prerequisites

1. **Mosyle Business or Higher** (requires Supervised mode)
2. Macs enrolled via **Automated Device Enrollment (ADE)** or **Device Enrollment**
3. Dashboard server running at `http://3.111.38.240/`
4. Agent executable built (see below)

---

## Step 1: Build the Agent Executable

On a Mac (not Windows):

```bash
cd agent/mac-deploy
npm install

# Download official Node (Homebrew Node has SEA sentinel bug)
curl -LO https://nodejs.org/dist/v20.18.1/node-v20.18.1-darwin-arm64.tar.xz
tar -xf node-v20.18.1-darwin-arm64.tar.xz

# Build
NODE_EXE=$PWD/node-v20.18.1-darwin-arm64/bin/node ./mac-build.sh
```

Output: `dist/mac-easyskill-agent`

---

## Step 2: Generate the TCC Profile

On a Mac with the agent installed:

```bash
cd agent/mac-deploy/mdm
./build-profile.sh --out ~/Desktop/easyskill-agent.mobileconfig
```

This reads the agent's code signature and creates a profile that:
- Grants Accessibility (non-revocable)
- Grants Screen Recording (non-revocable)
- Tags the background item as managed (toggle greyed out)

---

## Step 3: Upload to Mosyle

### 3a. Upload Files

Go to **Management → Files** and upload:

| File | Destination on Mac |
|------|-------------------|
| `mac-easyskill-agent` | `/tmp/mac-easyskill-agent` |
| `guard.sh` | `/tmp/easyskill-guard.sh` |

### 3b. Upload Scripts

Go to **Management → Scripts** and upload:

| Script | Run As | Trigger |
|--------|--------|---------|
| `mdm/mosyle-install.sh` | root | Install / Device check-in |
| `mdm/mosyle-network.sh` | root | Install / Device check-in |

### 3c. Upload Profile

Go to **Management → Profiles** and upload:

| Profile | Channel |
|---------|---------|
| `easyskill-agent.mobileconfig` | Device (System) |

**Important:** The profile must be assigned to the **Device channel**, not User channel. TCC and ServiceManagement payloads only work on supervised Macs via Device channel.

---

## Step 4: Create Deployment Group

1. Go to **Management → Groups**
2. Create a group: `Easyskill-Monitored`
3. Add target Macs to this group

---

## Step 5: Assign Resources

Assign to the `Easyskill-Monitored` group:

1. **Profile:** `easyskill-agent.mobileconfig`
2. **Script:** `mosyle-install.sh` (run on check-in)
3. **Script:** `mosyle-network.sh` (run on check-in)
4. **File:** `mac-easyskill-agent` → `/tmp/`
5. **File:** `guard.sh` → `/tmp/`

---

## Step 6: Verify Deployment

After assignment, Mosyle pushes to Macs on next check-in (or immediately for ADE-enrolled Macs).

### Check from Mosyle:
- **Management → Devices** → select Mac → **Scripts** → verify both scripts show "Success"

### Check from the Mac (if you have SSH access):
```bash
# Verify agent is running
sudo /Library/Application\ Support/.easyskill-agent/mac-easyskill-agent --status

# Check guard log
sudo tail -20 /Library/Application\ Support/.easyskill-agent/guard.log

# Check agent log
tail -20 ~/Library/Logs/easyskill-agent.log
```

### Check from Dashboard:
Open `http://3.111.38.240/` and verify the Mac appears with timeline data.

---

## Troubleshooting

### Agent not starting
```bash
# Check launchd status
launchctl print gui/$(id -u)/com.easyskill.agent

# Check for errors
tail -50 ~/Library/Logs/easyskill-agent.log
```

### Permissions not granted
```bash
# Verify TCC profile is installed
sudo profiles list | grep easyskill

# Re-run permission request
sudo /Library/Application\ Support/.easyskill-agent/mac-easyskill-agent --request-permissions
```

### Guard not repairing
```bash
# Check guard is running
launchctl print system/com.easyskill.guard

# Check guard log
sudo tail -50 /Library/Application\ Support/.easyskill-agent/guard.log
```

### Network protection not active
```bash
# Check pf rules
sudo pfctl -s rules | grep easyskill

# Reload manually
sudo pfctl -f /etc/pf.conf
```

---

## Updating the Agent

When releasing a new version:

1. Build new executable on a Mac
2. Upload to Mosyle → Files (replace old)
3. Upload new `mosyle-install.sh` if scripts changed
4. Rebuild TCC profile: `./build-profile.sh --out new-profile.mobileconfig`
5. Upload new profile to Mosyle → Profiles
6. Trigger re-install: **Management → Devices** → select Mac → **Scripts** → re-run `mosyle-install.sh`

The guard will automatically pick up the new executable from `/tmp/` on next install run.

---

## Uninstalling

To remove from a specific Mac:

```bash
# Get the uninstall token
sudo cat /Library/Application\ Support/.easyskill-agent/.uninstall-token

# Uninstall
sudo /Library/Application\ Support/.easyskill-agent/mac-easyskill-agent --uninstall --token <token>
```

Or from Mosyle: remove the profile and scripts from the group, then push a cleanup script.

---

## Security Notes

- All agent files are owned by `root:wheel` — employee cannot modify without sudo password
- Backup copies in `/Library/Application Support/.easyskill-agent/.backup/` are `700 root:wheel`
- SHA-256 checksum verifies executable integrity every 30 seconds
- TCC permissions are managed by MDM — employee cannot revoke them
- pf firewall rules reload every 15 minutes — employee cannot permanently block the server
- Guard writes every repair to `/Library/Application Support/.easyskill-agent/guard.log`
