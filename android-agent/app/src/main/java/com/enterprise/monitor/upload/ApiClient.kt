package com.enterprise.monitor.upload

import com.enterprise.monitor.util.Prefs
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.asRequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.File
import java.util.concurrent.TimeUnit

class ApiClient(private val prefs: Prefs) {
    private val http = OkHttpClient.Builder()
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .writeTimeout(60, TimeUnit.SECONDS)
        .retryOnConnectionFailure(true)
        .build()

    fun register(deviceId: String, name: String, model: String, androidVersion: String): Boolean {
        val body = JSONObject().apply {
            put("device_id", deviceId)
            put("name", name)
            put("model", model)
            put("android_version", androidVersion)
        }.toString().toRequestBody("application/json".toMediaType())
        val req = Request.Builder()
            .url("${prefs.serverUrl}/api/v1/register")
            .post(body)
            .build()
        http.newCall(req).execute().use { resp ->
            if (!resp.isSuccessful) return false
            val json = JSONObject(resp.body?.string() ?: return false)
            prefs.deviceToken = json.getString("token")
            prefs.deviceId = deviceId
            prefs.registered = true
            return true
        }
    }

    fun sendTelemetry(json: String): Boolean {
        val token = prefs.deviceToken ?: return false
        val req = Request.Builder()
            .url("${prefs.serverUrl}/api/v1/telemetry")
            .addHeader("X-Device-Token", token)
            .post(json.toRequestBody("application/json".toMediaType()))
            .build()
        http.newCall(req).execute().use { return it.isSuccessful }
    }

    fun sendCall(file: File, ts: Long, number: String?, direction: String?, durationMs: Long): Boolean {
        val token = prefs.deviceToken ?: return false
        if (!file.exists()) return false
        val body = MultipartBody.Builder()
            .setType(MultipartBody.FORM)
            .addFormDataPart("ts", ts.toString())
            .addFormDataPart("number", number ?: "")
            .addFormDataPart("direction", direction ?: "unknown")
            .addFormDataPart("duration_ms", durationMs.toString())
            .addFormDataPart(
                "file", file.name,
                file.asRequestBody("audio/*".toMediaType())
            )
            .build()
        val req = Request.Builder()
            .url("${prefs.serverUrl}/api/v1/calls")
            .addHeader("X-Device-Token", token)
            .post(body)
            .build()
        http.newCall(req).execute().use { return it.isSuccessful }
    }
}
