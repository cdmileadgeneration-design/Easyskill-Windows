# Employee Activity Monitor

Android agent + centralized dashboard for **company-owned devices**.

- App usage (which app, for how long) — like ManicTime Android
- Files created / modified
- Call recording (upload-only, cannot be deleted on device)
- Location (enforced ON)
- Ringer/silent mode enforcement
- Uninstall blocked (Device Owner + server token)
- Dashboard at `http://3.111.38.240/`

> **Compliance:** Monitoring company-owned devices is typically permitted, but you must inform employees (work notice / acceptable-use policy) and follow your local labor/privacy law (GDPR, DPDP, etc.).

---

## 1. Server (AWS)

```bash
# on your EC2 instance (3.111.38.240)
scp -r server/* ubuntu@3.111.38.240:/tmp/ems
ssh ubuntu@3.111.38.240
cd /tmp/ems && bash deploy.sh
# then set EM_ADMIN_PASSWORD in /etc/systemd/system/employee-monitor.service
```

Dashboard: `http://3.111.38.240/` (default password `changeme` until you change it).

## 2. Android agent

Open `android-agent/` in Android Studio → Build APK.

### Make it Device Owner (required for full protection)

The device must be **factory reset** (or already unprovisioned). Then:

```bash
adb install -r app-debug.apk
adb shell dpm set-device-owner com.enterprise.monitor/.admin.MonitorDeviceAdmin
```

If the device has accounts, remove them first (`Settings → Accounts`), or factory-reset.

Device Owner gives you:

| Requirement | How |
|---|---|
| Cannot uninstall | Device Owner cannot be uninstalled without `dpm remove-active-admin` / factory reset; app also calls `setUninstallBlocked` |
| Location cannot go off | `DevicePolicyManager.setLocationEnabled(true)` re-enabled every cycle |
| Silent mode | Ringer-mode broadcast detected → immediately reverted + logged as violation |
| Call recording cannot be stopped/deleted | Recording stored in app-private storage, uploaded, no UI to delete |
| Survives reboot / force-stop | Boot receiver + AlarmManager + WorkManager watchdog |

### Optional: grant all-files access (better file monitoring)

```bash
adb shell appops set com.enterprise.monitor MANAGE_EXTERNAL_STORAGE allow
```

### Optional: make agent the preferred dialer (better call audio on Android 10+)

Open the app once → "Set as default dialer" prompt, or:
```bash
adb shell cmd role add-role-holder android.app.role.DIALER com.enterprise.monitor/.dialer.AgentDialer
```

## 3. Agent configuration

First launch → enter server URL (`http://3.111.38.240`) → **Register**.
Device appears on dashboard within seconds.

## 4. Removing an agent (admin only)

1. Dashboard is read-only for data; removal is physical/ADB only:
```bash
adb shell dpm remove-active-admin com.enterprise.monitor/.admin.MonitorDeviceAdmin
adb uninstall com.enterprise.monitor
```
2. Or factory reset the device (if you did not block it).

Employees have **no in-app path** to deactivate. The in-app "Deactivate" box requires a one-time code shown on the dashboard (Settings → Device → Revoke), and even then Device Owner still blocks uninstall until ADB/factory reset.

## 5. Project layout

```
employee-monitor/
├── server/           # FastAPI + SQLite + dashboard (deploy to AWS)
│   ├── app.py
│   ├── deploy.sh
│   └── static/
└── android-agent/    # Kotlin agent
    └── app/src/main/java/com/enterprise/monitor/
        ├── admin/       # Device admin / owner
        ├── service/     # Foreground monitor service + watchdog
        ├── collect/     # App usage, files, calls, location
        ├── policy/      # Location, ringer, uninstall protection
        ├── upload/      # Telemetry + recording uploader
        └── data/        # Local SQLite buffer
```
