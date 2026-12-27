// 用途：把手机里旧版 JoshMoney 账本文件（SQLite/joshmoney.db）复制一份并从副本读成 JSON 交给网页层，原文件只读不动（D-307）。
package com.openbizbooks.app

import android.content.Context
import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * 旧版 JoshMoney（RN 1.x / 原生 2.0）把账本存在 `files/SQLite/joshmoney.db`（expo-sqlite 的默认目录）。
 * 同一应用编号覆盖安装后这个文件还在，但新版不用它。这里只做一件事：把它**复制一份到缓存目录**，
 * 从副本里把每张表读成 JSON 交给网页层（网页层按「对账一致才带过来」处理，D-307）。
 * 原文件从不打开写入、不移动、不删除。
 */
object LegacyLedger {
    const val LEGACY_RELATIVE_PATH = "SQLite/joshmoney.db"

    /** 回给网页的消息：没有旧文件 → found=false；读失败 → error（下次启动再试）；否则 tables。 */
    fun read(context: Context): JSONObject = read(File(context.filesDir, LEGACY_RELATIVE_PATH), context.cacheDir)

    fun read(source: File, cacheDir: File): JSONObject {
        val msg = JSONObject().put("type", "legacyDb")
        if (!source.isFile) return msg.put("found", false)
        msg.put("found", true)
        val dir = File(cacheDir, "obb-legacy-${System.nanoTime()}")
        return try {
            dir.mkdirs()
            val copy = File(dir, "joshmoney.db")
            source.copyTo(copy, overwrite = true)
            // 旧版若在写入中途被杀，会留下日志文件；一并带上，副本才能还原到一致状态。
            for (suffix in listOf("-journal", "-wal", "-shm")) {
                val side = File(source.path + suffix)
                if (side.isFile) side.copyTo(File(copy.path + suffix), overwrite = true)
            }
            msg.put("tables", dump(copy))
        } catch (e: Exception) {
            msg.put("error", e.toString())
        } finally {
            dir.deleteRecursively()
        }
    }

    private fun dump(file: File): JSONObject {
        val tables = JSONObject()
        SQLiteDatabase.openDatabase(file.path, null, SQLiteDatabase.OPEN_READWRITE).use { db ->
            val names = mutableListOf<String>()
            db.rawQuery("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'android_metadata'", null).use { c ->
                while (c.moveToNext()) names.add(c.getString(0))
            }
            for (name in names) {
                val rows = JSONArray()
                db.rawQuery("SELECT * FROM \"" + name.replace("\"", "\"\"") + "\"", null).use { c ->
                    while (c.moveToNext()) {
                        val row = JSONObject()
                        for (i in 0 until c.columnCount) {
                            val key = c.getColumnName(i)
                            when (c.getType(i)) {
                                Cursor.FIELD_TYPE_INTEGER -> row.put(key, c.getLong(i))
                                Cursor.FIELD_TYPE_FLOAT -> c.getDouble(i).let { d -> row.put(key, if (d.isNaN() || d.isInfinite()) JSONObject.NULL else d) }
                                Cursor.FIELD_TYPE_STRING -> row.put(key, c.getString(i))
                                else -> row.put(key, JSONObject.NULL) // NULL 和二进制列：账目里用不到
                            }
                        }
                        rows.put(row)
                    }
                }
                tables.put(name, rows)
            }
        }
        return tables
    }
}
