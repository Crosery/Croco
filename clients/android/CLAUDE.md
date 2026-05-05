# clients/android/CLAUDE.md

Android client for cc-server. Single-Activity Compose shell that hosts a WebView pointed at the cc-server-served webui-chat. No native protocol code, no DI framework, no native chat UI. The webui-chat bundle does all the work; Android is a thin wrapper that gives it an APK form.

## What it is

- One Activity (`MainActivity`) gated by a single Compose route: if `ServerUrlStore` has no URL → `SettingsScreen`, else → `WebViewScreen`.
- `SettingsScreen` collects one field (`http(s)://host:port`) and writes it to DataStore Preferences (`device` store, key `server_url`). It only shows when the user explicitly hits 设置 → 更换服务器地址 inside the webui — first launch with no saved URL goes **straight into WebView** using `data.DEFAULT_SERVER_URL` (currently `http://100.103.251.118:7777`, the dev mac on tailscale).
- `WebViewScreen` instantiates an Android `WebView` inside `AndroidView`, enables JavaScript + DOM storage, sets `mixedContentMode=COMPATIBILITY`, points it at the saved or default URL. Back press calls `webView.goBack()` while history exists, otherwise lets the system handle (exits). The screen also wires a `WebChromeClient.onShowFileChooser` so `<input type=file>` in webui-chat opens the system picker (relays the result through an `ActivityResultLauncher`), and exposes a JS bridge `window.AndroidBridge.openSettings()` that webui-chat calls from its 设置 modal to pop SettingsScreen on demand.
- Sidebar drawer / picker dropdown / streaming markdown — all rendered by `clients/webui-chat/`. Any UI change ships to Android with no Kotlin code change.

## Stack

- Kotlin 2.3.21 / AGP 9.2.0 / Gradle 9.4.1 / JDK 21 (Android Studio bundled)
- compileSdk 36 / buildToolsVersion 36.1.0 / targetSdk 36 / minSdk 26
- Compose BOM 2025.12.01, Material 3 (used only for SettingsScreen)
- DataStore Preferences 1.1.1 for `server_url`
- androidx.webkit 1.12.1 for forward-compatible WebView APIs

No Hilt, no KSP, no Navigation, no OkHttp, no kotlinx.serialization, no Coil, no markdown-renderer. The earlier scaffold pulled all of these in; B-1 stripped them.

Versions live in `gradle/libs.versions.toml`. Bump from there, not inline.

## Build

```bash
cd cc-server/clients/android
./gradlew assembleDebug          # debug APK at app/build/outputs/apk/debug/app-debug.apk (~12 MB)
./gradlew assembleRelease        # signed release APK (needs keystore.properties — see B-5/release task)
./gradlew installDebug           # adb install onto attached device
```

First sync downloads ~500 MB into `~/.gradle/`. Mirrors are tencent + huawei + aliyun, hard-coded in `settings.gradle.kts` and `gradle/wrapper/gradle-wrapper.properties` because services.gradle.org redirects to github.com and aliyun's gradle-plugin / central indices have spotty coverage on KSP / AGP 9 markers.

JDK / SDK paths come from:
- `JAVA_HOME` → Android Studio bundled JBR (`/Applications/Android Studio.app/Contents/jbr/Contents/Home`)
- `local.properties` → `sdk.dir=$HOME/Library/Android/sdk` (gitignored)

Always `export JAVA_TOOL_OPTIONS=""` before invoking gradle — the user's shell exports a stale `-Dhttp.proxyHost= -Dhttps.proxyHost=` (empty string) that makes Java try to connect through a zero-host proxy and fail with `Connection refused` against `dl.google.com`.

## Layout

```
app/src/main/
├── AndroidManifest.xml         INTERNET + ACCESS_NETWORK_STATE only;
                                cleartext allowed for RFC1918 + localhost
                                via xml/network_security_config.xml.
├── res/
│   ├── values/{strings,themes}.xml
│   ├── xml/{network_security_config, data_extraction_rules, backup_rules}.xml
│   ├── drawable/ic_launcher_{background,foreground}.xml
│   └── mipmap-anydpi-v26/ic_launcher{,_round}.xml   adaptive icon (api 26+)
└── java/cn/crosery/cc/
    ├── App.kt                  plain Application
    ├── MainActivity.kt         edge-to-edge, Compose entry, switches between
                                SettingsScreen and WebViewScreen based on
                                ServerUrlStore.urlFlow
    ├── data/
    │   └── ServerUrlStore.kt   DataStore Preferences wrapper (key "server_url")
    └── ui/
        ├── SettingsScreen.kt   single OutlinedTextField + 进入 button,
                                validates http:// or https:// prefix
        ├── WebViewScreen.kt    AndroidView host of WebView; JS + DOM storage
                                + cookies + mixedContent COMPATIBILITY;
                                BackHandler when canGoBack; UA appends
                                "cc-android/0.1.0".
        └── theme/{Theme,Color,Type}.kt   M3 dynamic color (api 31+) + light/dark
```

## Network

`network_security_config.xml` permits cleartext only for RFC1918 (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16) and localhost. Any other host must be `https://` / `wss://`. cc-server typically runs on the LAN at `http://192.168.x.x:8080/`; the WebView loads that URL and webui-chat establishes its WebSocket back to the same origin from inside the page.

## Wrapper jar source

`gradle/wrapper/gradle-wrapper.jar` was produced by running `gradle wrapper --gradle-version 8.10.2` with a locally-extracted gradle 8.10.2 distribution from aliyun mirror, then bumped `distributionUrl` to gradle-9.4.1 to match AGP 9.2's minimum. The committed jar is the standard upstream artifact; gradle 8.10.2's wrapper bootstraps a 9.4.1 daemon without trouble.

## Why WebView instead of native Compose chat

The earlier plan was a full Compose chat UI talking JSON-RPC over OkHttp WebSocket. After 8 build attempts wrestling AGP / Kotlin / KSP / Hilt / Compose BOM version compatibility, the user pivoted to a WebView wrapper so the Android client and the web client are literally the same code (clients/webui-chat). Trade-off accepted: streaming markdown rendering goes through Android WebView (Blink, identical to mobile Chrome) instead of native Compose recomposition. Gain: zero double-implementation cost, no protocol layer to keep in sync, every webui-chat change ships to Android by reload.

## Pending

- B-4: install the APK on a device / emulator and walk through Settings → WebView with a live cc-server.
- Release: signing keystore at `~/.claude/secrets/release.keystore`, GitHub Actions workflow on tag push to assemble + upload to Releases. (Task #5)
