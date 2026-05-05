package cn.crosery.cc.data

import android.content.Context
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.firstOrNull
import kotlinx.coroutines.flow.map

private val Context.dataStore by preferencesDataStore(name = "device")

private val SERVER_URL = stringPreferencesKey("server_url")

// Hard-coded default points at the dev mac on tailscale so the app launches
// straight into WebView even on first run, both inside and outside the LAN.
// Override anytime through the in-app settings panel; cleared values fall
// back to this constant.
const val DEFAULT_SERVER_URL = "http://100.103.251.118:7777"

class ServerUrlStore(private val context: Context) {

    val urlFlow: Flow<String?> = context.dataStore.data.map { it[SERVER_URL] }

    /** Snapshot the saved URL or null on first read. */
    suspend fun current(): String? {
        return urlFlow.firstOrNull()
    }

    suspend fun set(url: String) {
        context.dataStore.edit { it[SERVER_URL] = url.trim().trimEnd('/') }
    }

    suspend fun clear() {
        context.dataStore.edit { it.remove(SERVER_URL) }
    }
}
