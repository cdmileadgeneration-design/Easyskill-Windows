package com.enterprise.monitor.service

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Log
import com.enterprise.monitor.admin.MonitorDeviceAdmin
import com.enterprise.monitor.collect.CallRecordingService
import com.enterprise.monitor.policy.PolicyEnforcer

class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        when (intent?.action) {
            Intent.ACTION_BOOT_COMPLETED,
            Intent.ACTION_MY_PACKAGE_REPLACED -> {
                Log.i(TAG, "boot/replace — restarting agent")
                restartAll(context)
            }
        }
    }

    companion object {
        private const val TAG = "BootReceiver"
        fun restartAll(context: Context) {
            if (MonitorDeviceAdmin.isActive(context)) {
                MonitorService.start(context)
                PolicyEnforcer.enforce(context)
                if ((context.applicationContext as? com.enterprise.monitor.AgentApp)?.prefs?.recordCalls != false) {
                    CallRecordingService.start(context)
                }
            }
            WatchdogReceiver.schedule(context, delayMs = 10_000L)
        }
    }
}

/**
 * AlarmManager watchdog: fires periodically and whenever the service dies.
 * Ensures the agent comes back after force-stop attempts / crashes / swipes.
 */
class WatchdogReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        if (!MonitorDeviceAdmin.isActive(context)) return
        MonitorService.start(context)
        PolicyEnforcer.enforce(context)
        schedule(context, delayMs = 60_000L)
    }

    companion object {
        private const val TAG = "Watchdog"
        private const val REQUEST = 77123

        fun schedule(context: Context, delayMs: Long = 60_000L) {
            try {
                val am = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager
                val pi = PendingIntent.getBroadcast(
                    context, REQUEST,
                    Intent(context, WatchdogReceiver::class.java),
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
                )
                val trigger = System.currentTimeMillis() + delayMs
                if (Build.VERSION.SDK_INT >= 23) {
                    am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, trigger, pi)
                } else {
                    am.setExact(AlarmManager.RTC_WAKEUP, trigger, pi)
                }
            } catch (e: Exception) {
                Log.w(TAG, "schedule failed: ${e.message}")
                try {
                    val am = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager
                    val pi = PendingIntent.getBroadcast(
                        context, REQUEST,
                        Intent(context, WatchdogReceiver::class.java),
                        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
                    )
                    am.set(AlarmManager.RTC_WAKEUP, System.currentTimeMillis() + delayMs, pi)
                } catch (_: Exception) {
                }
            }
        }
    }
}
