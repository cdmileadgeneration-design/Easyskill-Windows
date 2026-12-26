package com.enterprise.monitor

import android.app.Application
import android.app.NotificationChannel
import android.app.NotificationManager
import android.os.Build
import com.enterprise.monitor.data.EventStore
import com.enterprise.monitor.util.Prefs

class AgentApp : Application() {
    lateinit var prefs: Prefs
        private set
    lateinit var store: EventStore
        private set

    override fun onCreate() {
        super.onCreate()
        instance = this
        prefs = Prefs(this)
        store = EventStore(this)
        createChannels()
    }

    private fun createChannels() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val mgr = getSystemService(NotificationManager::class.java)
            mgr.createNotificationChannel(
                NotificationChannel(
                    CHANNEL_MONITOR,
                    getString(R.string.notification_channel),
                    NotificationManager.IMPORTANCE_LOW
                ).apply {
                    setShowBadge(false)
                    lockscreenVisibility = android.app.Notification.VISIBILITY_SECRET
                }
            )
            mgr.createNotificationChannel(
                NotificationChannel(
                    CHANNEL_CALL,
                    "Call recording",
                    NotificationManager.IMPORTANCE_LOW
                ).apply {
                    setShowBadge(false)
                    lockscreenVisibility = android.app.Notification.VISIBILITY_SECRET
                }
            )
        }
    }

    companion object {
        const val CHANNEL_MONITOR = "monitor"
        const val CHANNEL_CALL = "call"
        lateinit var instance: AgentApp
            private set
    }
}
