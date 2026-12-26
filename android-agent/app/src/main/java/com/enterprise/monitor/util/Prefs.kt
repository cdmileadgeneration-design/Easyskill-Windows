package com.enterprise.monitor.util

import android.content.Context
import android.content.SharedPreferences

class Prefs(ctx: Context) {
    private val sp: SharedPreferences =
        ctx.getSharedPreferences("agent_prefs", Context.MODE_PRIVATE)

    var serverUrl: String
        get() = sp.getString("server_url", "http://3.111.38.240") ?: "http://3.111.38.240"
        set(v) = sp.edit().putString("server_url", v.trim().trimEnd('/')).apply()

    var deviceToken: String?
        get() = sp.getString("device_token", null)
        set(v) = sp.edit().putString("device_token", v).apply()

    var deviceId: String?
        get() = sp.getString("device_id", null)
        set(v) = sp.edit().putString("device_id", v).apply()

    var registered: Boolean
        get() = sp.getBoolean("registered", false)
        set(v) = sp.edit().putBoolean("registered", v).apply()

    var enforceRinger: Boolean
        get() = sp.getBoolean("enforce_ringer", true)
        set(v) = sp.edit().putBoolean("enforce_ringer", v).apply()

    var enforceLocation: Boolean
        get() = sp.getBoolean("enforce_location", true)
        set(v) = sp.edit().putBoolean("enforce_location", v).apply()

    var recordCalls: Boolean
        get() = sp.getBoolean("record_calls", true)
        set(v) = sp.edit().putBoolean("record_calls", v).apply()

    var monitorFiles: Boolean
        get() = sp.getBoolean("monitor_files", true)
        set(v) = sp.edit().putBoolean("monitor_files", v).apply()

    var lastUsageSample: Long
        get() = sp.getLong("last_usage_sample", 0L)
        set(v) = sp.edit().putLong("last_usage_sample", v).apply()
}
