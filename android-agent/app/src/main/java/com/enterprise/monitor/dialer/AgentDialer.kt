package com.enterprise.monitor.dialer

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.telecom.CallScreeningService
import android.telecom.Call

/**
 * Placeholder so the package can be offered as the preferred dialer.
 * Becoming the default dialer improves call-recording capability on
 * Android 10+ (VOICE_CALL audio source is restricted to dialers/privileged apps).
 *
 * Provisioning:
 *   adb shell cmd role add-role-holder android.app.role.DIALER com.enterprise.monitor/.dialer.AgentDialer
 */
class AgentDialer : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        try {
            startActivity(Intent(Intent.ACTION_DIAL))
        } catch (_: Exception) {
        }
        finish()
    }
}

/** Required companion service when holding the DIALER role on some OEMs. */
class AgentCallScreening : CallScreeningService() {
    override fun onScreenCall(callDetails: Call.Details) {
        respondToCall(
            callDetails,
            CallScreeningService.CallResponse.Builder()
                .setDisallowCall(false)
                .setRejectCall(false)
                .setSilenceCall(false)
                .setSkipCallLog(false)
                .setSkipNotification(false)
                .build()
        )
    }
}
