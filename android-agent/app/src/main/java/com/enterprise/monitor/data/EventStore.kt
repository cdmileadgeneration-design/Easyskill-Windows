package com.enterprise.monitor.data

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import org.json.JSONObject

data class EventRow(
    val id: Long,
    val ts: Long,
    val type: String,
    val pkg: String?,
    val durationMs: Long?,
    val path: String?,
    val size: Long?,
    val lat: Double?,
    val lon: Double?,
    val accuracy: Double?,
    val extra: String?
)

class EventStore(ctx: Context) : SQLiteOpenHelper(ctx, "agent_events.db", null, 1) {
    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            """CREATE TABLE events(
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ts INTEGER NOT NULL,
                type TEXT NOT NULL,
                package TEXT,
                duration_ms INTEGER,
                path TEXT,
                size INTEGER,
                lat REAL,
                lon REAL,
                accuracy REAL,
                extra TEXT
            )"""
        )
        db.execSQL("CREATE INDEX idx_ts ON events(ts)")
        db.execSQL("CREATE INDEX idx_type ON events(type)")
        db.execSQL(
            """CREATE TABLE pending_calls(
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ts INTEGER NOT NULL,
                number TEXT,
                direction TEXT,
                duration_ms INTEGER,
                file_path TEXT NOT NULL
            )"""
        )
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {}

    fun insert(
        ts: Long = System.currentTimeMillis() / 1000,
        type: String,
        pkg: String? = null,
        durationMs: Long? = null,
        path: String? = null,
        size: Long? = null,
        lat: Double? = null,
        lon: Double? = null,
        accuracy: Double? = null,
        extra: String? = null
    ) {
        val v = ContentValues().apply {
            put("ts", ts)
            put("type", type)
            put("package", pkg)
            if (durationMs != null) put("duration_ms", durationMs)
            if (path != null) put("path", path)
            if (size != null) put("size", size)
            if (lat != null) put("lat", lat)
            if (lon != null) put("lon", lon)
            if (accuracy != null) put("accuracy", accuracy)
            if (extra != null) put("extra", extra)
        }
        writableDatabase.insert("events", null, v)
    }

    fun insertCall(ts: Long, number: String?, direction: String?, durationMs: Long, filePath: String) {
        val v = ContentValues().apply {
            put("ts", ts)
            put("number", number)
            put("direction", direction)
            put("duration_ms", durationMs)
            put("file_path", filePath)
        }
        writableDatabase.insert("pending_calls", null, v)
    }

    fun pendingEvents(limit: Int = 200): List<EventRow> {
        val out = mutableListOf<EventRow>()
        readableDatabase.rawQuery(
            "SELECT * FROM events ORDER BY id ASC LIMIT $limit", null
        ).use { c ->
            while (c.moveToNext()) {
                out.add(
                    EventRow(
                        id = c.getLong(0),
                        ts = c.getLong(1),
                        type = c.getString(2),
                        pkg = c.getString(3),
                        durationMs = if (c.isNull(4)) null else c.getLong(4),
                        path = c.getString(5),
                        size = if (c.isNull(6)) null else c.getLong(6),
                        lat = if (c.isNull(7)) null else c.getDouble(7),
                        lon = if (c.isNull(8)) null else c.getDouble(8),
                        accuracy = if (c.isNull(9)) null else c.getDouble(9),
                        extra = c.getString(10)
                    )
                )
            }
        }
        return out
    }

    fun deleteEvents(ids: List<Long>) {
        if (ids.isEmpty()) return
        val db = writableDatabase
        db.beginTransaction()
        try {
            ids.chunked(500).forEach { chunk ->
                val ph = chunk.joinToString(",") { "?" }
                db.delete("events", "id IN ($ph)", chunk.map { it.toString() }.toTypedArray())
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    fun pendingCalls(): List<Pair<Long, String>> {
        val out = mutableListOf<Pair<Long, String>>()
        readableDatabase.rawQuery("SELECT id, file_path FROM pending_calls ORDER BY id ASC", null)
            .use { c ->
                while (c.moveToNext()) out.add(c.getLong(0) to c.getString(1))
            }
        return out
    }

    fun callMeta(id: Long): Triple<Long, String?, String?>? {
        readableDatabase.rawQuery(
            "SELECT ts, number, direction FROM pending_calls WHERE id=?", arrayOf(id.toString())
        ).use { c ->
            if (c.moveToFirst()) return Triple(c.getLong(0), c.getString(1), c.getString(2))
        }
        return null
    }

    fun deleteCall(id: Long) {
        writableDatabase.delete("pending_calls", "id=?", arrayOf(id.toString()))
    }

    fun eventCount(): Int {
        readableDatabase.rawQuery("SELECT COUNT(*) FROM events", null).use {
            if (it.moveToFirst()) return it.getInt(0)
        }
        return 0
    }

    fun toJson(rows: List<EventRow>): String {
        val arr = org.json.JSONArray()
        rows.forEach { r ->
            val o = JSONObject().apply {
                put("ts", r.ts)
                put("type", r.type)
                r.pkg?.let { put("package", it) }
                r.durationMs?.let { put("duration_ms", it) }
                r.path?.let { put("path", it) }
                r.size?.let { put("size", it) }
                r.lat?.let { put("lat", it) }
                r.lon?.let { put("lon", it) }
                r.accuracy?.let { put("accuracy", it) }
                r.extra?.let { put("extra", it) }
            }
            arr.put(o)
        }
        return JSONObject().put("events", arr).toString()
    }
}
