package com.enterprise.monitor.collect

import android.os.FileObserver
import android.os.StatFs
import android.util.Log
import com.enterprise.monitor.AgentApp
import java.io.File
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Watches shared-storage directories for created/modified files.
 * Requires MANAGE_EXTERNAL_STORAGE on Android 11+ for full coverage.
 */
class FileMonitor(private val app: AgentApp) {
    private val tag = "FileMonitor"
    private val executor = Executors.newSingleThreadExecutor()
    private val observers = mutableListOf<FileObserver>()
    private var running = false

    private val watchDirs = listOf(
        "/storage/emulated/0/Download",
        "/storage/emulated/0/Documents",
        "/storage/emulated/0/DCIM",
        "/storage/emulated/0/Pictures",
        "/storage/emulated/0/Movies",
        "/storage/emulated/0/Music",
        "/storage/emulated/0/Audio",
        "/storage/emulated/0/Recordings",
        "/sdcard/Download",
        "/sdcard/Documents"
    )

    fun start() {
        if (running) return
        running = true
        executor.execute {
            watchDirs.forEach { path ->
                val dir = File(path)
                if (!dir.isDirectory || !dir.canRead()) return@forEach
                try {
                    val obs = buildObserver(dir)
                    observers.add(obs)
                    obs.startWatching()
                    Log.i(tag, "watching $path")
                } catch (e: Exception) {
                    Log.w(tag, "cannot watch $path: ${e.message}")
                }
            }
        }
    }

    fun stop() {
        running = false
        observers.forEach {
            try {
                it.stopWatching()
            } catch (_: Exception) {
            }
        }
        observers.clear()
    }

    private fun buildObserver(dir: File): FileObserver {
        val mask = FileObserver.CREATE or FileObserver.MOVED_TO or FileObserver.CLOSE_WRITE
        @Suppress("DEPRECATION")
        return object : FileObserver(dir, mask) {
            override fun onEvent(event: Int, path: String?) {
                if (path == null || !running) return
                if (path.contains(".nomedia") || path.startsWith(".")) return
                val f = File(dir, path)
                val size = try {
                    if (f.isFile) f.length() else 0L
                } catch (_: Exception) {
                    0L
                }
                val type = if (event == FileObserver.CREATE || event == FileObserver.MOVED_TO)
                    "file_created" else "file_modified"
                app.store.insert(
                    type = type,
                    path = f.absolutePath,
                    size = size
                )
            }
        }
    }

    companion object {
        fun diskFreeGb(): String {
            return try {
                val stat = StatFs("/storage/emulated/0")
                val free = stat.availableBlocksLong * stat.blockSizeLong
                "%.1f GB free".format(free / 1024.0 / 1024.0 / 1024.0)
            } catch (_: Exception) {
                "?"
            }
        }
    }
}
