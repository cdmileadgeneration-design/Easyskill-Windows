package com.enterprise.monitor.collect

import android.app.Notification
import android.app.Service
import android.content.Context
import android.content.Intent
import android.media.MediaRecorder
import android.os.Build
import android.os.IBinder
import android.telephony.PhoneStateListener
import android.telephony.TelephonyManager
import android.util.Log
import androidx.core.app.NotificationCompat
import com.enterprise.monitor.AgentApp
import com.enterprise.monitor.R
import java.io.File
import java.io.IOException

/**
 * Records cellular calls. Recordings are written to app-private storage
 * (employees cannot see or delete them via Files/Gallery), queued, and
 * uploaded to the server. Local file is deleted only after server ACK.
 *
 * Note: Android 10+ restricts VOICE_CALL audio source to privileged/default-dialer
 * apps. We try VOICE_CALL first, fall back to MIC (agent mic side).
 */
class CallRecordingService : Service() {
    private var recorder: MediaRecorder? = null
    private var file: File? = null
    private var startTs = 0L
    private var number: String? = null
    private var direction = "unknown"
    private var callActive = false
    private var listener: PhoneStateListener? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        startForeground(NOTIF_ID, buildNotification())
        if (listener == null) {
            val tm = getSystemService(Context.TELEPHONY_SERVICE) as TelephonyManager
            @Suppress("DEPRECATION")
            listener = object : PhoneStateListener() {
                override fun onCallStateChanged(state: Int, phoneNumber: String?) {
                    handleState(state, phoneNumber)
                }
            }
            @Suppress("DEPRECATION")
            tm.listen(listener, PhoneStateListener.LISTEN_CALL_STATE)
        }
        return START_STICKY
    }

    private fun handleState(state: Int, phoneNumber: String?) {
        when (state) {
            TelephonyManager.CALL_STATE_OFFHOOK -> {
                if (!callActive) {
                    callActive = true
                    number = phoneNumber
                    direction = if (phoneNumber.isNullOrEmpty()) "outbound" else "inbound"
                    startRecording()
                }
            }
            TelephonyManager.CALL_STATE_IDLE -> {
                if (callActive) {
                    callActive = false
                    stopRecording(success = true)
                }
            }
        }
    }

    private fun startRecording() {
        if (!(applicationContext as AgentApp).prefs.recordCalls) return
        stopRecording(success = false)
        val dir = File(filesDir, "calls").apply { mkdirs() }
        val f = File(dir, "call_${System.currentTimeMillis()}.3gp")
        file = f
        startTs = System.currentTimeMillis() / 1000

        // VOICE_CALL = full duplex (needs default-dialer/privileged); MIC = fallback
        val sources = listOf(
            @Suppress("DEPRECATION")
            MediaRecorder.AudioSource.VOICE_CALL,
            MediaRecorder.AudioSource.VOICE_COMMUNICATION,
            MediaRecorder.AudioSource.MIC
        )
        var lastErr: Exception? = null
        for (src in sources) {
            val rec = if (Build.VERSION.SDK_INT >= 31) {
                MediaRecorder(this)
            } else {
                @Suppress("DEPRECATION")
                MediaRecorder()
            }
            try {
                rec.setAudioSource(src)
                rec.setOutputFormat(MediaRecorder.OutputFormat.THREE_GPP)
                rec.setAudioEncoder(MediaRecorder.AudioEncoder.AMR_NB)
                rec.setAudioSamplingRate(8000)
                rec.setOutputFile(f.absolutePath)
                rec.prepare()
                rec.start()
                recorder = rec
                Log.i(TAG, "recording started source=$src -> ${f.name}")
                return
            } catch (e: Exception) {
                lastErr = e
                try {
                    rec.reset()
                    rec.release()
                } catch (_: Exception) {
                }
            }
        }
        recorder = null
        Log.w(TAG, "startRecording failed: ${lastErr?.message}")
        (applicationContext as AgentApp).store.insert(
            type = "call_record_failed",
            extra = lastErr?.message ?: "unknown"
        )
    }

    private fun stopRecording(success: Boolean) {
        val rec = recorder ?: return
        recorder = null
        try {
            rec.stop()
        } catch (e: RuntimeException) {
            Log.w(TAG, "stop failed: ${e.message}")
            success_flag = false
        }
        try {
            rec.release()
        } catch (_: Exception) {
        }

        val f = file ?: return
        file = null
        val durationMs = (System.currentTimeMillis() / 1000 - startTs) * 1000
        val ok = success && success_flag && f.exists() && f.length() > 500
        success_flag = true

        val app = applicationContext as AgentApp
        if (ok) {
            app.store.insertCall(
                ts = startTs,
                number = number,
                direction = direction,
                durationMs = durationMs,
                filePath = f.absolutePath
            )
            Log.i(TAG, "call queued for upload: ${f.name} (${f.length()} bytes)")
        } else {
            f.delete()
            Log.i(TAG, "call discarded (too short/failed)")
        }
        number = null
    }

    private var success_flag = true

    private fun buildNotification(): Notification {
        return NotificationCompat.Builder(this, AgentApp.CHANNEL_CALL)
            .setSmallIcon(R.drawable.ic_shield)
            .setContentTitle("Call logging active")
            .setContentText("Company call policy is enforced.")
            .setOngoing(true)
            .setSilent(true)
            .build()
    }

    override fun onDestroy() {
        stopRecording(success = true)
        listener?.let {
            @Suppress("DEPRECATION")
            (getSystemService(Context.TELEPHONY_SERVICE) as TelephonyManager).listen(
                it, PhoneStateListener.LISTEN_NONE
            )
        }
        super.onDestroy()
    }

    companion object {
        private const val TAG = "CallRecorder"
        private const val NOTIF_ID = 42

        fun start(context: Context) {
            val i = Intent(context, CallRecordingService::class.java)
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

        fun stop(context: Context) {
            try {
                context.stopService(Intent(context, CallRecordingService::class.java))
            } catch (_: Exception) {
            }
        }
    }
}
