package com.enterprise.monitor.service

import android.app.Notification
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import com.enterprise.monitor.AgentApp
import com.enterprise.monitor.MainActivity
import com.enterprise.monitor.R
import com.enterprise.monitor.admin.MonitorDeviceAdmin
import com.enterprise.monitor.collect.AppUsageCollector
import com.enterprise.monitor.collect.CallRecordingService
import com.enterprise.monitor.collect.FileMonitor
import com.enterprise.monitor.collect.LocationCollector
import com.enterprise.monitor.policy.PolicyEnforcer
import com.enterprise.monitor.upload.ApiClient
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.io.File

class MonitorService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private lateinit var app: AgentApp
    private lateinit var api: ApiClient
    private lateinit var usage: AppUsageCollector
    private lateinit var location: LocationCollector
    private var fileMonitor: FileMonitor? = null
    private var wakeLock: PowerManager.WakeLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        app = application as AgentApp
        api = ApiClient(app.prefs)
        usage = AppUsageCollector(this)
        location = LocationCollector(this)
        startForeground(NOTIF_ID, buildNotification())
        acquireWakeLock()
        startWatchdog()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        Log.i(TAG, "MonitorService started")
        val startedAt = System.currentTimeMillis()
        scope.launch { loop(startedAt) }
        return START_STICKY
    }

    private suspend fun loop(startedAt: Long) {
        // initial burst
        PolicyEnforcer.enforce(this)
        usage.sample()
        location.sample()
        if (app.prefs.monitorFiles && fileMonitor == null) {
            fileMonitor = FileMonitor(app).also { it.start() }
        }
        if (app.prefs.recordCalls) {
            CallRecordingService.start(this)
        }

        var tick = 0
        while (scope.isActive) {
            delay(30_000L)
            tick++

            try {
                PolicyEnforcer.enforce(this)
            } catch (e: Exception) {
                Log.w(TAG, "enforce: ${e.message}")
            }

            if (tick % 2 == 0) { // every 60s
                try {
                    usage.sample()
                } catch (e: Exception) {
                    Log.w(TAG, "usage: ${e.message}")
                }
            }
            if (tick % 10 == 0) { // every 5 min
                try {
                    location.sample()
                } catch (e: Exception) {
                    Log.w(TAG, "loc: ${e.message}")
                }
            }
            if (tick % 4 == 0) { // every 2 min
                try {
                    flush()
                } catch (e: Exception) {
                    Log.w(TAG, "flush: ${e.message}")
                }
            }

            // service-killed detection: if we were restarted, log it
            if (System.currentTimeMillis() - startedAt > 60_000 && tick == 2) {
                // healthy
            }
        }
    }

    private fun flush() {
        if (!app.prefs.registered || app.prefs.deviceToken == null) return
        val store = app.store

        val rows = store.pendingEvents(300)
        if (rows.isNotEmpty()) {
            val json = store.toJson(rows)
            if (api.sendTelemetry(json)) {
                store.deleteEvents(rows.map { it.id })
                Log.i(TAG, "uploaded ${rows.size} events")
            }
        }

        store.pendingCalls().forEach { (id, path) ->
            val meta = store.callMeta(id) ?: return@forEach
            val f = File(path)
            if (!f.exists()) {
                store.deleteCall(id)
                return@forEach
            }
            val ok = api.sendCall(f, meta.first, meta.second, meta.third, 0L)
            if (ok) {
                f.delete() // delete local only after server ACK
                store.deleteCall(id)
                Log.i(TAG, "uploaded call ${f.name}")
            }
        }
    }

    private fun acquireWakeLock() {
        try {
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "emp:monitor").apply {
                setReferenceCounted(false)
                acquire()
            }
        } catch (_: Exception) {
        }
    }

    private fun startWatchdog() {
        WatchdogReceiver.schedule(this)
    }

    private fun buildNotification(): Notification {
        val pi = PendingIntent.getActivity(
            this, 0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        return NotificationCompat.Builder(this, AgentApp.CHANNEL_MONITOR)
            .setSmallIcon(R.drawable.ic_shield)
            .setContentTitle(getString(R.string.notification_title))
            .setContentText(getString(R.string.notification_text))
            .setContentIntent(pi)
            .setOngoing(true)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .build()
    }

    override fun onDestroy() {
        scope.cancel()
        fileMonitor?.stop()
        location.stop()
        wakeLock?.let {
            try {
                if (it.isHeld) it.release()
            } catch (_: Exception) {
            }
        }
        // immediately request restart
        scheduleQuickRestart(this)
        super.onDestroy()
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        scheduleQuickRestart(this)
        super.onTaskRemoved(rootIntent)
    }

    companion object {
        private const val TAG = "MonitorService"
        private const val NOTIF_ID = 1

        fun start(context: Context) {
            val i = Intent(context, MonitorService::class.java)
            try {
                if (Build.VERSION.SDK_INT >= 26) {
                    context.startForegroundService(i)
                } else {
                    context.startService(i)
                }
            } catch (e: Exception) {
                Log.w(TAG, "start failed: ${e.message}")
            }
        }

        fun scheduleQuickRestart(context: Context) {
            WatchdogReceiver.schedule(context, delayMs = 5_000L)
        }
    }
}
