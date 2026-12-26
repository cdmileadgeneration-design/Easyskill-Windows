package com.enterprise.monitor.policy

import android.app.admin.DevicePolicyManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.media.AudioManager
import android.os.Build
import android.util.Log
import com.enterprise.monitor.AgentApp

/**
 * Blocks silent / vibrate mode on company devices.
 * On any ringer-mode change to silent/vibrate, reverts to NORMAL and logs a violation.
 */
class RingerGuardReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != AudioManager.RINGER_MODE_CHANGED_ACTION) return
        val app = context.applicationContext as? AgentApp ?: return
        if (!app.prefs.enforceRinger) return

        val am = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        val mode = am.ringerMode
        if (mode == AudioManager.RINGER_MODE_SILENT || mode == AudioManager.RINGER_MODE_VIBRATE) {
            Log.i(TAG, "Silent/vibrate detected — reverting to normal")
            try {
                am.ringerMode = AudioManager.RINGER_MODE_NORMAL
            } catch (e: Exception) {
                Log.w(TAG, "revert failed: ${e.message}")
            }
            app.store.insert(
                type = "ringer_violation",
                extra = if (mode == AudioManager.RINGER_MODE_SILENT) "silent" else "vibrate"
            )
        }
    }

    companion object {
        private const val TAG = "RingerGuard"
    }
}

/**
 * Periodic enforcement of location ON + ringer state (catches missed broadcasts).
 */
object PolicyEnforcer {
    private const val TAG = "PolicyEnforcer"

    fun enforce(context: Context) {
        val app = context.applicationContext as AgentApp
        val dpm = context.getSystemService(Context.DEVICE_POLICY_SERVICE) as DevicePolicyManager
        val cn = com.enterprise.monitor.admin.MonitorDeviceAdmin.componentName(context)

        if (app.prefs.enforceLocation) {
            enforceLocation(context, dpm, cn, app)
        }
        if (app.prefs.enforceRinger) {
            enforceRinger(context, app)
        }
    }

    private fun enforceLocation(
        context: Context,
        dpm: DevicePolicyManager,
        cn: android.content.ComponentName,
        app: AgentApp
    ) {
        try {
            val enabled = isLocationEnabled(context)
            if (!enabled) {
                Log.i(TAG, "Location OFF — re-enabling")
                if (android.os.Build.VERSION.SDK_INT >= 29 && dpm.isDeviceOwnerApp(context.packageName)) {
                    try {
                        dpm.setLocationEnabled(cn, true)
                    } catch (e: Exception) {
                        Log.w(TAG, "dpm.setLocationEnabled failed: ${e.message}")
                    }
                }
                if (!isLocationEnabled(context)) {
                    // Fallback: try settings toggle via settings secure (may require owner)
                    try {
                        android.provider.Settings.Secure.putInt(
                            context.contentResolver,
                            android.provider.Settings.Secure.LOCATION_MODE,
                            android.provider.Settings.Secure.LOCATION_MODE_HIGH_ACCURACY
                        )
                    } catch (_: Exception) {
                    }
                }
                if (!isLocationEnabled(context)) {
                    app.store.insert(type = "location_disabled", extra = "reenable_failed")
                } else {
                    app.store.insert(type = "location_disabled", extra = "reenabled")
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "location enforce error: ${e.message}")
        }
    }

    private fun enforceRinger(context: Context, app: AgentApp) {
        try {
            val am = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
            if (am.ringerMode != AudioManager.RINGER_MODE_NORMAL) {
                Log.i(TAG, "Ringer not normal — forcing normal")
                am.ringerMode = AudioManager.RINGER_MODE_NORMAL
                app.store.insert(
                    type = "ringer_violation",
                    extra = "periodic_revert"
                )
            }
        } catch (e: Exception) {
            Log.w(TAG, "ringer enforce error: ${e.message}")
        }
    }

    fun isLocationEnabled(context: Context): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            val lm = context.getSystemService(Context.LOCATION_SERVICE) as android.location.LocationManager
            lm.isProviderEnabled(android.location.LocationManager.GPS_PROVIDER) ||
                lm.isProviderEnabled(android.location.LocationManager.NETWORK_PROVIDER)
        } else {
            @Suppress("DEPRECATION")
            val mode = android.provider.Settings.Secure.getInt(
                context.contentResolver,
                android.provider.Settings.Secure.LOCATION_MODE,
                android.provider.Settings.Secure.LOCATION_MODE_OFF
            )
            mode != android.provider.Settings.Secure.LOCATION_MODE_OFF
        }
    }
}
