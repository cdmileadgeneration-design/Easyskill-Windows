#!/usr/bin/env bash
# Provision a factory-reset (or account-free) company device as Device Owner.
# Usage: ./provision-device.sh <serial>   (optional; defaults to sole connected device)
set -euo pipefail

SERIAL="${1:-}"
ADB=adb
[ -n "$SERIAL" ] && ADB="adb -s $SERIAL"

PKG=com.enterprise.monitor
ADMIN="$PKG/.admin.MonitorDeviceAdmin"

echo "==> Checking device"
$ADB get-state >/dev/null

echo "==> Installing APK (build app/build/outputs/apk/debug/app-debug.apk first)"
APK="$(dirname "$0")/../android-agent/app/build/outputs/apk/debug/app-debug.apk"
[ -f "$APK" ] || { echo "APK not found: $APK"; exit 1; }
$ADB install -r "$APK"

echo "==> Clearing Google accounts (required before set-device-owner)"
$ADB shell "dumpsys account | grep -E 'Account \{' || true"

echo "==> Setting Device Owner"
$ADB shell dpm set-device-owner "$ADMIN"

echo "==> Granting all-files access (file monitoring)"
$ADB shell appops set $PKG MANAGE_EXTERNAL_STORAGE allow || true

echo "==> Granting usage access"
$ADB shell appops set $PKG GET_USAGE_STATS allow || true

echo "==> Granting background location"
$ADB shell appops set $PKG android:location allow || true
$ADB shell appops set $PKG ACCESS_BACKGROUND_LOCATION allow || true

echo "==> Disabling battery optimization"
$ADB shell dumpsys deviceidle whitelist +$PKG || true

echo "==> Preferred dialer role (better call recording on Android 10+)"
$ADB shell cmd role add-role-holder android.app.role.DIALER $PKG/.dialer.AgentDialer || true

echo "==> Launching agent for registration UI"
$ADB shell monkey -p $PKG -c android.intent.category.LAUNCHER 1 || true

echo ""
echo "Done. On the phone: grant any permission prompts, tap Register."
echo "Verify owner: adb shell dpm list-owners"
echo "Dashboard:    http://3.111.38.240/"
