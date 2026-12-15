package expo.modules.t3proxyauth

import android.app.Activity
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.security.KeyChain
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.ClientCertRequest
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.window.OnBackInvokedCallback
import android.window.OnBackInvokedDispatcher
import androidx.annotation.RequiresApi
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import java.util.concurrent.Executors

/**
 * In-app Android WebView activity for signing in through reverse proxies (mTLS client cert +
 * Anubis + Authentik ForwardAuth) and optionally completing T3 Code OIDC pairing in one step.
 *
 * Cookies set in this WebView live in Android's shared CookieManager and are automatically sent
 * on subsequent React Native fetch(), WebSocket, expo-image, and preview tunnel requests.
 */
class ProxyAuthActivity : Activity() {
  private val certExecutor = Executors.newSingleThreadExecutor()
  private var webView: WebView? = null
  private var titleView: TextView? = null
  private var doneButton: Button? = null
  private var progressBar: ProgressBar? = null
  private var backInvokedCallback: Any? = null

  private var mode: String = MODE_PROXY_SESSION
  private var startUrl: String = ""
  private var targetHost: String = ""
  private var callbackScheme: String? = null
  private var seenExternalHost = false
  private var completed = false

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)

    mode = intent.getStringExtra(EXTRA_MODE) ?: MODE_PROXY_SESSION
    startUrl = intent.getStringExtra(EXTRA_START_URL).orEmpty().trim()
    targetHost = intent.getStringExtra(EXTRA_TARGET_HOST)
      ?.trim()
      ?.takeIf { it.isNotEmpty() }
      ?: Uri.parse(startUrl).host.orEmpty()
    callbackScheme = intent.getStringExtra(EXTRA_CALLBACK_SCHEME)?.trim()?.takeIf { it.isNotEmpty() }

    if (startUrl.isEmpty()) {
      setResult(RESULT_CANCELED)
      finish()
      return
    }

    val isDark =
      (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
        Configuration.UI_MODE_NIGHT_YES
    val barBg = if (isDark) Color.parseColor("#141416") else Color.parseColor("#F5F5F7")
    val barFg = if (isDark) Color.parseColor("#F4F4F5") else Color.parseColor("#18181B")
    val dividerColor = if (isDark) Color.parseColor("#27272A") else Color.parseColor("#E4E4E7")
    val accentColor = if (isDark) Color.parseColor("#93C5FD") else Color.parseColor("#2563EB")

    WindowCompat.getInsetsController(window, window.decorView).apply {
      isAppearanceLightStatusBars = !isDark
      isAppearanceLightNavigationBars = !isDark
    }

    val root = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      setBackgroundColor(barBg)
      layoutParams = ViewGroup.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT
      )
    }

    val toolbar = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      setBackgroundColor(barBg)
      setPadding(dp(8), dp(8), dp(8), dp(8))
      layoutParams = LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.WRAP_CONTENT
      )
    }

    val closeBtn = Button(this).apply {
      text = "Cancel"
      isAllCaps = false
      setTextColor(barFg)
      setBackgroundColor(Color.TRANSPARENT)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
      minWidth = 0
      minimumWidth = 0
      setPadding(dp(12), dp(8), dp(12), dp(8))
      setOnClickListener { finishCancelled() }
    }

    val titleText = TextView(this).apply {
      text = targetHost.ifEmpty { "Sign in" }
      setTextColor(barFg)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.MIDDLE
      gravity = Gravity.CENTER
      setPadding(dp(8), 0, dp(8), 0)
      layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
    }
    titleView = titleText

    val actionBtn = Button(this).apply {
      text = if (mode == MODE_PROXY_SESSION) "Done" else "Reload"
      isAllCaps = false
      setTextColor(accentColor)
      setBackgroundColor(Color.TRANSPARENT)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
      minWidth = 0
      minimumWidth = 0
      setPadding(dp(12), dp(8), dp(12), dp(8))
      setOnClickListener {
        if (mode == MODE_PROXY_SESSION) {
          finishSuccess(webView?.url)
        } else {
          webView?.reload()
        }
      }
    }
    doneButton = actionBtn

    toolbar.addView(closeBtn)
    toolbar.addView(titleText)
    toolbar.addView(actionBtn)

    val progress = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
      max = 100
      progress = 0
      visibility = View.INVISIBLE
      layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(3))
    }
    progressBar = progress

    val divider = View(this).apply {
      setBackgroundColor(dividerColor)
      layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 1)
    }

    val view = WebView(this).apply {
      layoutParams = LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        0,
        1f
      )
    }
    webView = view

    root.addView(toolbar)
    root.addView(progress)
    root.addView(divider)
    root.addView(view)

    ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
      val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime())
      v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
      insets
    }

    setContentView(root)
    configureWebView(view)
    registerBackHandler()
    view.loadUrl(startUrl)
  }

  private fun configureWebView(view: WebView) {
    val cookieManager = CookieManager.getInstance()
    cookieManager.setAcceptCookie(true)
    cookieManager.setAcceptThirdPartyCookies(view, true)

    view.settings.apply {
      javaScriptEnabled = true
      domStorageEnabled = true
      databaseEnabled = true
      mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
      setSupportMultipleWindows(false)
    }

    view.webChromeClient = object : WebChromeClient() {
      override fun onProgressChanged(view: WebView?, newProgress: Int) {
        progressBar?.apply {
          progress = newProgress
          visibility = if (newProgress in 1..99) View.VISIBLE else View.INVISIBLE
        }
      }
    }

    view.webViewClient = object : WebViewClient() {
      override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
        val uri = request?.url ?: return false
        val scheme = uri.scheme?.lowercase() ?: return false
        val expectedScheme = callbackScheme?.lowercase()
        if (mode == MODE_OAUTH_PAIR && expectedScheme != null && scheme == expectedScheme) {
          finishSuccess(uri.toString())
          return true
        }
        // Keep standard web navigation inside this WebView; ignore unknown custom schemes cleanly.
        return scheme != "http" && scheme != "https"
      }

      override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
        val uri = url?.let { runCatching { Uri.parse(it) }.getOrNull() }
        val host = uri?.host
        if (!host.isNullOrEmpty()) {
          titleView?.text = host
          if (targetHost.isNotEmpty() && !host.equals(targetHost, ignoreCase = true)) {
            seenExternalHost = true
          }
        }
      }

      override fun onPageFinished(view: WebView?, url: String?) {
        if (completed || mode != MODE_PROXY_SESSION || view == null || url.isNullOrEmpty()) return
        val uri = runCatching { Uri.parse(url) }.getOrNull() ?: return
        val host = uri.host ?: return
        val path = uri.path.orEmpty()
        if (!host.equals(targetHost, ignoreCase = true)) return
        if (path.startsWith("/outpost.goauthentik.io/")) return

        val cookieStatus = T3ProxyAuthNetwork.readCookieStatus(url)
        val hasRelevantAuthProgress = seenExternalHost || cookieStatus.hasAuthentikProxyCookie
        if (!hasRelevantAuthProgress) return

        // Confirm neither Anubis PoW nor an Authentik login shell is currently displayed before
        // auto-closing. The user can also tap "Done" manually at any time.
        view.evaluateJavascript(
          "(function(){return !document.getElementById('anubis_challenge') && !document.querySelector('ak-flow-executor') && !(document.title && document.title.toLowerCase().indexOf('not a bot') !== -1);})()"
        ) { result ->
          if (!completed && result?.trim() == "true") {
            finishSuccess(url)
          }
        }
      }

      override fun onReceivedClientCertRequest(view: WebView?, request: ClientCertRequest?) {
        if (request == null) return
        val savedAlias = T3ProxyAuthNetwork.getClientCertAlias(this@ProxyAuthActivity)
        if (savedAlias != null) {
          certExecutor.execute {
            val loaded = T3ProxyAuthNetwork.loadMatchingSelectedCredentials(
              this@ProxyAuthActivity,
              request.keyTypes,
              request.principals
            )
            if (loaded != null) {
              request.proceed(loaded.privateKey, loaded.chain)
            } else {
              runOnUiThread { promptForClientCert(request) }
            }
          }
        } else {
          promptForClientCert(request)
        }
      }
    }
  }

  @Suppress("DEPRECATION")
  private fun promptForClientCert(request: ClientCertRequest) {
    if (isFinishing || isDestroyed) {
      request.cancel()
      return
    }
    KeyChain.choosePrivateKeyAlias(
      this,
      { chosenAlias ->
        if (chosenAlias.isNullOrBlank()) {
          request.cancel()
          return@choosePrivateKeyAlias
        }
        T3ProxyAuthNetwork.setClientCertAlias(this@ProxyAuthActivity, chosenAlias)
        certExecutor.execute {
          val loaded = T3ProxyAuthNetwork.loadCredentialsForAlias(this@ProxyAuthActivity, chosenAlias)
          if (loaded != null) {
            request.proceed(loaded.privateKey, loaded.chain)
          } else {
            request.cancel()
          }
        }
      },
      request.keyTypes,
      request.principals,
      request.host,
      request.port,
      null
    )
  }

  private fun registerBackHandler() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      backInvokedCallback = registerBackHandlerApi33()
    }
  }

  @RequiresApi(Build.VERSION_CODES.TIRAMISU)
  private fun registerBackHandlerApi33(): OnBackInvokedCallback {
    val callback = OnBackInvokedCallback { handleBackNavigation() }
    onBackInvokedDispatcher.registerOnBackInvokedCallback(
      OnBackInvokedDispatcher.PRIORITY_DEFAULT,
      callback
    )
    return callback
  }

  @RequiresApi(Build.VERSION_CODES.TIRAMISU)
  private fun unregisterBackHandlerApi33(callback: Any) {
    if (callback is OnBackInvokedCallback) {
      runCatching { onBackInvokedDispatcher.unregisterOnBackInvokedCallback(callback) }
    }
  }

  @Suppress("DEPRECATION")
  override fun onBackPressed() {
    handleBackNavigation()
  }

  private fun handleBackNavigation() {
    val view = webView
    if (view != null && view.canGoBack()) {
      view.goBack()
    } else {
      finishCancelled()
    }
  }

  private fun finishSuccess(callbackUrl: String?) {
    if (completed) return
    completed = true
    T3ProxyAuthNetwork.clearInternalT3CookiesForHost(targetHost)
    runCatching { CookieManager.getInstance().flush() }
    val status = T3ProxyAuthNetwork.readCookieStatus(startUrl)
    val data = Intent().apply {
      putExtra(EXTRA_CALLBACK_URL, callbackUrl)
      putExtra(EXTRA_HAS_COOKIES, status.hasCookies)
      putExtra(EXTRA_HAS_AUTHENTIK_COOKIE, status.hasAuthentikProxyCookie)
    }
    setResult(RESULT_OK, data)
    finish()
  }

  private fun finishCancelled() {
    if (completed) return
    completed = true
    T3ProxyAuthNetwork.clearInternalT3CookiesForHost(targetHost)
    runCatching { CookieManager.getInstance().flush() }
    setResult(RESULT_CANCELED)
    finish()
  }

  override fun onDestroy() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      backInvokedCallback?.let { unregisterBackHandlerApi33(it) }
      backInvokedCallback = null
    }
    webView?.apply {
      stopLoading()
      destroy()
    }
    webView = null
    certExecutor.shutdownNow()
    super.onDestroy()
  }

  private fun dp(value: Int): Int =
    TypedValue.applyDimension(
      TypedValue.COMPLEX_UNIT_DIP,
      value.toFloat(),
      resources.displayMetrics
    ).toInt()

  companion object {
    const val MODE_OAUTH_PAIR = "oauth-pair"
    const val MODE_PROXY_SESSION = "proxy-session"

    const val EXTRA_MODE = "t3.proxy_auth.mode"
    const val EXTRA_START_URL = "t3.proxy_auth.start_url"
    const val EXTRA_TARGET_HOST = "t3.proxy_auth.target_host"
    const val EXTRA_CALLBACK_SCHEME = "t3.proxy_auth.callback_scheme"

    const val EXTRA_CALLBACK_URL = "t3.proxy_auth.callback_url"
    const val EXTRA_HAS_COOKIES = "t3.proxy_auth.has_cookies"
    const val EXTRA_HAS_AUTHENTIK_COOKIE = "t3.proxy_auth.has_authentik_cookie"
  }
}
