package cn.crosery.cc.ui

import android.annotation.SuppressLint
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.view.ViewGroup
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.app.Activity
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.systemBars
import androidx.compose.material3.Button
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.viewinterop.AndroidView

@Composable
@SuppressLint("SetJavaScriptEnabled")
fun WebViewScreen(
    url: String,
    onResetUrl: () -> Unit,
    onSaveUrl: (String) -> Unit = {},
) {
    val context = LocalContext.current
    var canGoBack by remember { mutableStateOf(false) }

    // Pending callback for the in-flight <input type="file"> chooser. WebView
    // calls onShowFileChooser → we stash filePathCallback here, launch the
    // system picker, then onReceiveValue back when the user picks.
    val pendingFilePathCallback = remember { mutableStateOf<ValueCallback<Array<Uri>>?>(null) }

    val pickImagesLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.StartActivityForResult(),
    ) { result ->
        val callback = pendingFilePathCallback.value
        pendingFilePathCallback.value = null
        if (callback == null) return@rememberLauncherForActivityResult
        val uris: Array<Uri> = if (result.resultCode == Activity.RESULT_OK) {
            val data = result.data
            val clip = data?.clipData
            when {
                clip != null -> Array(clip.itemCount) { i -> clip.getItemAt(i).uri }
                data?.data != null -> arrayOf(data.data!!)
                else -> emptyArray()
            }
        } else {
            emptyArray()
        }
        callback.onReceiveValue(uris)
    }

    val webView = remember {
        WebView(context).apply {
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                mediaPlaybackRequiresUserGesture = false
                mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
                cacheMode = WebSettings.LOAD_DEFAULT
                useWideViewPort = true
                loadWithOverviewMode = true
                userAgentString = "$userAgentString cc-android/0.1.0"
                allowFileAccess = true
                allowContentAccess = true
            }
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                    return false
                }

                override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
                    canGoBack = view.canGoBack()
                }
            }
            // JS bridge for the webui settings panel. openSettings() pops
            // the native SettingsScreen (legacy fallback). saveAndReload(url)
            // persists the new URL into DataStore and then reloads the
            // WebView in-place — no flash through SettingsScreen.
            val mainHandler = Handler(Looper.getMainLooper())
            val webViewRef = this
            addJavascriptInterface(object {
                @JavascriptInterface
                fun openSettings() {
                    mainHandler.post { onResetUrl() }
                }

                @JavascriptInterface
                fun saveAndReload(newUrl: String) {
                    val trimmed = newUrl.trim().trimEnd('/')
                    if (trimmed.isEmpty()) return
                    mainHandler.post {
                        onSaveUrl(trimmed)
                        webViewRef.loadUrl(trimmed)
                    }
                }
            }, "AndroidBridge")
            webChromeClient = object : WebChromeClient() {
                override fun onShowFileChooser(
                    webView: WebView,
                    filePathCallback: ValueCallback<Array<Uri>>,
                    fileChooserParams: FileChooserParams,
                ): Boolean {
                    // Replace any stale callback before stashing the new one,
                    // otherwise the previous chooser is left dangling and
                    // future <input type=file> clicks get swallowed by WebView.
                    pendingFilePathCallback.value?.onReceiveValue(null)
                    pendingFilePathCallback.value = filePathCallback

                    val intent = fileChooserParams.createIntent().apply {
                        if (fileChooserParams.mode == FileChooserParams.MODE_OPEN_MULTIPLE) {
                            putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                        }
                    }
                    return try {
                        pickImagesLauncher.launch(intent)
                        true
                    } catch (e: Exception) {
                        pendingFilePathCallback.value = null
                        false
                    }
                }
            }
            // Initial loadUrl is handled by the LaunchedEffect below so url
            // changes (settings panel save) reload in one place.
        }
    }

    // Track the URL the WebView is actually pointed at so re-entering the
    // composable with a different `url` (e.g. after the user saved a new
    // server in the settings panel and store.urlFlow emitted) reloads the
    // WebView instead of leaving it on the stale one.
    val loadedUrl = remember { mutableStateOf("") }
    LaunchedEffect(url) {
        if (loadedUrl.value != url) {
            loadedUrl.value = url
            webView.loadUrl(url)
        }
    }

    DisposableEffect(Unit) {
        onDispose {
            webView.stopLoading()
            webView.destroy()
            // If activity is being torn down with a chooser still in flight,
            // tell WebView the user cancelled so it doesn't leak the callback.
            pendingFilePathCallback.value?.onReceiveValue(null)
            pendingFilePathCallback.value = null
        }
    }

    BackHandler(enabled = canGoBack) {
        webView.goBack()
        canGoBack = webView.canGoBack()
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .padding(WindowInsets.systemBars.asPaddingValues()),
    ) {
        AndroidView(
            factory = { webView },
            modifier = Modifier.fillMaxSize(),
        )
    }
}

@Composable
fun ConnectErrorScreen(message: String, onRetry: () -> Unit) {
    Box(modifier = Modifier.fillMaxSize()) {
        Text(message)
        Button(onClick = onRetry) { Text("重新设置") }
    }
}
