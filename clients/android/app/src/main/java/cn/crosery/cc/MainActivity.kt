package cn.crosery.cc

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import cn.crosery.cc.data.DEFAULT_SERVER_URL
import cn.crosery.cc.data.ServerUrlStore
import cn.crosery.cc.ui.SettingsScreen
import cn.crosery.cc.ui.WebViewScreen
import cn.crosery.cc.ui.theme.CcTheme
import kotlinx.coroutines.launch

private sealed interface Route {
    data object Loading : Route
    data object Settings : Route
    data class Web(val url: String) : Route
}

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        val store = ServerUrlStore(applicationContext)
        setContent { CcTheme { Root(store) } }
    }
}

@Composable
private fun Root(store: ServerUrlStore) {
    val scope = rememberCoroutineScope()
    var route by remember { mutableStateOf<Route>(Route.Loading) }
    var forceSettings by remember { mutableStateOf(false) }

    LaunchedEffect(Unit) {
        // First-launch with no saved URL falls back to the tailscale default
        // so the user lands directly in the WebView. Any subsequent edit
        // through SettingsScreen overrides it.
        store.urlFlow.collect { saved ->
            val url = if (saved.isNullOrBlank()) DEFAULT_SERVER_URL else saved
            route = Route.Web(url)
        }
    }

    val current = if (forceSettings) Route.Settings else route
    when (current) {
        Route.Loading -> Box(modifier = Modifier.fillMaxSize())
        Route.Settings -> {
            val initial = (route as? Route.Web)?.url ?: DEFAULT_SERVER_URL
            SettingsScreen(
                initialUrl = initial,
                onSave = { url ->
                    scope.launch {
                        store.set(url)
                        forceSettings = false
                    }
                },
            )
        }
        is Route.Web -> WebViewScreen(
            url = current.url,
            onResetUrl = { forceSettings = true },
            onSaveUrl = { url ->
                scope.launch { store.set(url) }
            },
        )
    }
}
