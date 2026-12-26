package com.enterprise.monitor

import android.Manifest
import android.app.Activity
import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import com.enterprise.monitor.admin.MonitorDeviceAdmin
import com.enterprise.monitor.collect.CallRecordingService
import com.enterprise.monitor.service.MonitorService
import com.enterprise.monitor.upload.ApiClient
import java.util.UUID

class MainActivity : AppCompatActivity() {
    private lateinit var status: TextView
    private lateinit var setupBox: View
    private lateinit var runtimeBox: View
    private lateinit var runtimeStatus: TextView
    private lateinit var serverUrl: EditText

    private val app get() = application as AgentApp

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        status = findViewById(R.id.status)
        setupBox = findViewById(R.id.setupBox)
        runtimeBox = findViewById(R.id.runtimeBox)
        runtimeStatus = findViewById(R.id.runtimeStatus)
        serverUrl = findViewById(R.id.serverUrl)

        serverUrl.setText(app.prefs.serverUrl)

        findViewById<Button>(R.id.btnRegister).setOnClickListener { register() }
        findViewById<Button>(R.id.btnEnableAdmin).setOnClickListener { enableAdmin() }
        findViewById<Button>(R.id.btnGrants).setOnClickListener { requestAllGrants() }
        findViewById<Button>(R.id.btnStart).setOnClickListener { ensureRunning() }

        if (savedInstanceState == null) {
            requestAllGrants()
        }
    }

    override fun onResume() {
        super.onResume()
        refresh()
    }

    private fun refresh() {
        val adminActive = MonitorDeviceAdmin.isActive(this)
        val isOwner = MonitorDeviceAdmin.isOwner(this)
        val registered = app.prefs.registered && !app.prefs.deviceToken.isNullOrEmpty()

        val lines = buildList {
            add(if (adminActive) "✓ Device admin active" else "✗ Device admin NOT active")
            add(if (isOwner) "✓ Device Owner (max protection)" else "○ Device Owner: not set (ADB step)")
            add(if (registered) "✓ Registered with server" else "✗ Not registered")
            add(if (isUninstallBlocked()) "✓ Uninstall blocked" else "○ Uninstall block pending")
            add("Location enforce: ${if (app.prefs.enforceLocation) "ON" else "OFF"}")
            add("Ringer enforce: ${if (app.prefs.enforceRinger) "ON" else "OFF"}")
            add("Call recording: ${if (app.prefs.recordCalls) "ON" else "OFF"}")
            add("Server: ${app.prefs.serverUrl}")
            add("Pending events: ${app.store.eventCount()}")
        }
        status.text = lines.joinToString("\n")
        status.setTextColor(ContextCompat.getColor(this, R.color.status_ok))

        if (adminActive && registered) {
            setupBox.visibility = View.GONE
            runtimeBox.visibility = View.VISIBLE
            runtimeStatus.text = buildString {
                appendLine("Monitoring agent: RUNNING")
                appendLine("Protection: ${if (isOwner) "DEVICE OWNER" else "DEVICE ADMIN"}")
                appendLine("Uninstall: BLOCKED")
                appendLine("Employees cannot disable these policies.")
            }
            ensureRunning(silent = true)
        } else {
            setupBox.visibility = View.VISIBLE
            runtimeBox.visibility = View.GONE
        }
    }

    private fun isUninstallBlocked(): Boolean {
        return try {
            val dpm = getSystemService(DEVICE_POLICY_SERVICE) as DevicePolicyManager
            dpm.isUninstallBlocked(MonitorDeviceAdmin.componentName(this), packageName)
        } catch (_: Exception) {
            false
        }
    }

    private fun register() {
        val url = serverUrl.text.toString().trim().ifEmpty { "http://3.111.38.240" }
        app.prefs.serverUrl = url
        val deviceId = app.prefs.deviceId ?: UUID.randomUUID().toString().also {
            app.prefs.deviceId = it
        }
        val model = "${Build.MANUFACTURER} ${Build.MODEL}"
        val name = Settings.Secure.getString(contentResolver, Settings.Secure.ANDROID_ID) ?: deviceId
        Thread {
            try {
                val ok = ApiClient(app.prefs).register(deviceId, name, model, Build.VERSION.RELEASE)
                runOnUiThread {
                    Toast.makeText(
                        this,
                        if (ok) "Registered with server" else "Registration failed — check server URL",
                        Toast.LENGTH_LONG
                    ).show()
                    refresh()
                }
            } catch (e: Exception) {
                runOnUiThread {
                    Toast.makeText(this, "Error: ${e.message}", Toast.LENGTH_LONG).show()
                }
            }
        }.start()
    }

    private fun enableAdmin() {
        if (MonitorDeviceAdmin.isActive(this)) {
            Toast.makeText(this, "Already active", Toast.LENGTH_SHORT).show()
            refresh()
            return
        }
        val intent = Intent(DevicePolicyManager.ACTION_ADD_DEVICE_ADMIN).apply {
            putExtra(
                DevicePolicyManager.EXTRA_DEVICE_ADMIN,
                MonitorDeviceAdmin.componentName(this@MainActivity)
            )
            putExtra(
                DevicePolicyManager.EXTRA_ADD_EXPLANATION,
                getString(R.string.admin_description)
            )
        }
        startActivity(intent)
    }

    private fun requestAllGrants() {
        val needed = mutableListOf<String>()
        val perms = buildList {
            add(Manifest.permission.RECORD_AUDIO)
            add(Manifest.permission.READ_PHONE_STATE)
            add(Manifest.permission.READ_CALL_LOG)
            add(Manifest.permission.ACCESS_FINE_LOCATION)
            add(Manifest.permission.ACCESS_COARSE_LOCATION)
            add(Manifest.permission.POST_NOTIFICATIONS)
            if (Build.VERSION.SDK_INT < 33) {
                add(Manifest.permission.READ_EXTERNAL_STORAGE)
            } else {
                add(Manifest.permission.READ_MEDIA_AUDIO)
            }
        }
        perms.forEach {
            if (ContextCompat.checkSelfPermission(this, it) != PackageManager.PERMISSION_GRANTED) {
                needed.add(it)
            }
        }
        if (needed.isNotEmpty()) {
            ActivityCompat.requestPermissions(this, needed.toTypedArray(), REQ_PERMS)
        }

        // special access screens
        if (!Settings.canDrawOverlays(this)) {
            // not strictly required; skip
        }
        try {
            val pm = getSystemService(POWER_SERVICE) as PowerManager
            if (!pm.isIgnoringBatteryOptimizations(packageName)) {
                val intent = Intent(
                    Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                    Uri.parse("package:$packageName")
                )
                startActivity(intent)
            }
        } catch (_: Exception) {
        }

        if (Build.VERSION.SDK_INT >= 30 && !EnvironmentIsAllFilesAccess()) {
            try {
                startActivity(
                    Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION).apply {
                        data = Uri.parse("package:$packageName")
                    }
                )
            } catch (_: Exception) {
            }
        }

        // usage access
        try {
            startActivity(Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS))
        } catch (_: Exception) {
        }

        // background location (Android 10+)
        if (Build.VERSION.SDK_INT >= 29) {
            try {
                if (ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_BACKGROUND_LOCATION)
                    != PackageManager.PERMISSION_GRANTED
                ) {
                    ActivityCompat.requestPermissions(
                        this,
                        arrayOf(Manifest.permission.ACCESS_BACKGROUND_LOCATION),
                        REQ_BG_LOC
                    )
                }
            } catch (_: Exception) {
            }
        }
    }

    private fun EnvironmentIsAllFilesAccess(): Boolean {
        return if (Build.VERSION.SDK_INT >= 30) {
            android.os.Environment.isExternalStorageManager()
        } else true
    }

    private fun ensureRunning(silent: Boolean = false) {
        if (!MonitorDeviceAdmin.isActive(this)) {
            if (!silent) Toast.makeText(this, "Activate device protection first", Toast.LENGTH_SHORT).show()
            enableAdmin()
            return
        }
        if (!app.prefs.registered) {
            if (!silent) Toast.makeText(this, "Register with server first", Toast.LENGTH_SHORT).show()
            return
        }
        MonitorService.start(this)
        if (app.prefs.recordCalls) CallRecordingService.start(this)
        if (!silent) Toast.makeText(this, "Monitoring ensured", Toast.LENGTH_SHORT).show()
        refresh()
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        refresh()
    }

    /**
     * Employees cannot finish here: the real uninstall path is blocked by
     * Device Owner + setUninstallBlocked. This screen only exists for
     * IT-admin provisioning feedback.
     */
    companion object {
        private const val REQ_PERMS = 1001
        private const val REQ_BG_LOC = 1002
    }
}
