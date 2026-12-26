package com.enterprise.monitor.collect

import android.app.usage.UsageEvents
import android.app.usage.UsageStatsManager
import android.content.Context
import android.content.pm.PackageManager
import com.enterprise.monitor.AgentApp
import com.enterprise.monitor.util.Prefs

/**
 * Samples UsageStatsManager and records per-app foreground durations.
 */
class AppUsageCollector(private val context: Context) {
    private val prefs: Prefs get() = (context.applicationContext as AgentApp).prefs
    private val store get() = (context.applicationContext as AgentApp).store

    fun sample() {
        val usm = context.getSystemService(Context.USAGE_STATS_SERVICE) as? UsageStatsManager ?: return
        val now = System.currentTimeMillis()
        var start = prefs.lastUsageSample
        if (start <= 0 || start > now - 60_000) start = now - 15 * 60 * 1000L
        if (start > now) return

        val events = usm.queryEvents(start, now) ?: return
        val pm = context.packageManager

        var currentPkg: String? = null
        var currentStart = start
        val durations = HashMap<String, Long>()

        val ev = UsageEvents.Event()
        while (events.hasNextEvent()) {
            events.getNextEvent(ev)
            when (ev.eventType) {
                UsageEvents.Event.ACTIVITY_RESUMED,
                UsageEvents.Event.ACTIVITY_PAUSED,
                UsageEvents.Event.ACTIVITY_STOPPED -> {
                    val movingTo = if (ev.eventType == UsageEvents.Event.ACTIVITY_RESUMED) ev.packageName else null
                    val prev = currentPkg
                    if (prev != null && prev != movingTo) {
                        val dur = ev.timeStamp - currentStart
                        if (dur > 0) {
                            durations[prev] = (durations[prev] ?: 0L) + dur
                        }
                    }
                    if (movingTo != null) {
                        currentPkg = movingTo
                        currentStart = ev.timeStamp
                    } else if (currentPkg == ev.packageName) {
                        currentPkg = null
                    }
                }
                UsageEvents.Event.USER_INTERACTION -> {
                    // keep foreground window open on interaction
                }
            }
        }
        // close out trailing session
        if (currentPkg != null) {
            val dur = now - currentStart
            if (dur > 0) durations[currentPkg] = (durations[currentPkg] ?: 0L) + dur
        }

        var total = 0L
        durations.forEach { (pkg, ms) ->
            if (ms < 1000) return@forEach
            total += ms
            store.insert(type = "app_usage", pkg = safeLabel(pm, pkg), durationMs = ms)
        }
        prefs.lastUsageSample = now
        if (total > 0) {
            store.insert(type = "usage_sample", extra = "window_ms=${now - start};apps=${durations.size}")
        }
    }

    private fun safeLabel(pm: PackageManager, pkg: String): String {
        return try {
            val info = pm.getApplicationInfo(pkg, 0)
            pm.getApplicationLabel(info).toString() + " ($pkg)"
        } catch (_: Exception) {
            pkg
        }
    }
}
