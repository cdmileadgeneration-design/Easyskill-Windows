package com.enterprise.monitor.collect

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import androidx.core.content.ContextCompat
import com.enterprise.monitor.AgentApp

class LocationCollector(private val context: Context) : LocationListener {
    private val app get() = context.applicationContext as AgentApp
    private val handler = Handler(Looper.getMainLooper())
    private var lastFlush = 0L

    private val flushRunnable = object : Runnable {
        override fun run() {
            sample()
            handler.postDelayed(this, 5 * 60 * 1000L)
        }
    }

    fun start() {
        if (!hasPermission()) return
        handler.removeCallbacks(flushRunnable)
        handler.postDelayed(flushRunnable, 10_000L)
    }

    fun stop() {
        handler.removeCallbacks(flushRunnable)
        try {
            val lm = context.getSystemService(Context.LOCATION_SERVICE) as LocationManager
            lm.removeUpdates(this)
        } catch (_: Exception) {
        }
    }

    private fun hasPermission(): Boolean {
        return ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) ==
            PackageManager.PERMISSION_GRANTED
    }

    fun sample() {
        if (!hasPermission()) return
        try {
            val lm = context.getSystemService(Context.LOCATION_SERVICE) as LocationManager
            val provider = when {
                lm.isProviderEnabled(LocationManager.GPS_PROVIDER) -> LocationManager.GPS_PROVIDER
                lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER) -> LocationManager.NETWORK_PROVIDER
                else -> return
            }
            val loc: Location? = lm.getLastKnownLocation(provider)
                ?: lm.getLastKnownLocation(LocationManager.PASSIVE_PROVIDER)
            if (loc != null) {
                val ts = System.currentTimeMillis() / 1000
                // throttle: one point per 60s unless accuracy improved a lot
                if (ts - lastFlush >= 60 || loc.accuracy < 30) {
                    lastFlush = ts
                    app.store.insert(
                        type = "location",
                        lat = loc.latitude,
                        lon = loc.longitude,
                        accuracy = loc.accuracy.toDouble()
                    )
                }
            }
            lm.requestSingleUpdate(provider, this, Looper.getMainLooper())
        } catch (_: Exception) {
        }
    }

    override fun onLocationChanged(location: Location) {
        app.store.insert(
            type = "location",
            lat = location.latitude,
            lon = location.longitude,
            accuracy = location.accuracy.toDouble()
        )
        lastFlush = System.currentTimeMillis() / 1000
    }

    @Deprecated("Deprecated in Java")
    override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) {}
    override fun onProviderEnabled(provider: String) {}
    override fun onProviderDisabled(provider: String) {}
}
