package com.enterprise.monitor.admin

import android.app.admin.DeviceAdminReceiver
import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.UserManager
import android.util.Log
import com.enterprise.monitor.AgentApp
import com.enterprise.monitor.service.MonitorService

class MonitorDeviceAdmin : DeviceAdminReceiver() {

    override fun onEnabled(context: Context, intent: Intent) {
        super.onEnabled(context, intent)
        Log.i(TAG, "Device admin enabled")
        val dpm = context.getSystemService(Context.DEVICE_POLICY_SERVICE) as DevicePolicyManager
        val cn = ComponentName(context, MonitorDeviceAdmin::class.java)

        try {
            dpm.setUninstallBlocked(cn, context.packageName, true)
        } catch (e: Exception) {
            Log.w(TAG, "setUninstallBlocked failed: ${e.message}")
        }

        try {
            if (dpm.isDeviceOwnerApp(context.packageName)) {
                dpm.addUserRestriction(cn, UserManager.DISALLOW_SAFE_BOOT)
                dpm.addUserRestriction(cn, UserManager.DISALLOW_USB_FILE_TRANSFER)
                try {
                    dpm.addUserRestriction(cn, UserManager.DISALLOW_FACTORY_RESET)
                } catch (_: Exception) {
                }
                if (android.os.Build.VERSION.SDK_INT >= 29) {
                    dpm.setLocationEnabled(cn, true)
                }
                Log.i(TAG, "Device-owner policies applied")
            }
        } catch (e: Exception) {
            Log.w(TAG, "owner policies failed: ${e.message}")
        }

        MonitorService.start(context)
    }

    override fun onDisabled(context: Context, intent: Intent) {
        super.onDisabled(context, intent)
        Log.w(TAG, "Device admin disabled")
        try {
            val store = (context.applicationContext as AgentApp).store
            store.insert(type = "uninstall_attempt", extra = "device_admin_disabled")
        } catch (_: Exception) {
        }
    }

    override fun onPasswordChanged(context: Context, intent: Intent) {}
    override fun onPasswordFailed(context: Context, intent: Intent) {}
    override fun onPasswordSucceeded(context: Context, intent: Intent) {}

    companion object {
        private const val TAG = "MonitorAdmin"
        fun componentName(context: Context): ComponentName =
            ComponentName(context.applicationContext, MonitorDeviceAdmin::class.java)

        fun isActive(context: Context): Boolean {
            val dpm = context.getSystemService(Context.DEVICE_POLICY_SERVICE) as DevicePolicyManager
            return dpm.isAdminActive(componentName(context))
        }

        fun isOwner(context: Context): Boolean {
            val dpm = context.getSystemService(Context.DEVICE_POLICY_SERVICE) as DevicePolicyManager
            return try {
                dpm.isDeviceOwnerApp(context.packageName)
            } catch (_: Exception) {
                false
            }
        }
    }
}
