package expo.modules.t3proxyauth

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.security.KeyChain
import android.util.Log
import android.webkit.CookieManager
import android.webkit.WebView
import com.facebook.react.modules.network.OkHttpClientFactory
import com.facebook.react.modules.network.OkHttpClientProvider
import com.facebook.react.modules.network.ReactCookieJarContainer
import java.lang.ref.WeakReference
import java.net.InetAddress
import java.net.Socket
import java.security.KeyStore
import java.security.Principal
import java.security.PrivateKey
import java.security.cert.X509Certificate
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLEngine
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509ExtendedKeyManager
import javax.net.ssl.X509TrustManager
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.OkHttpClient

private const val TAG = "T3ProxyAuthNetwork"
private const val PREFS_NAME = "t3_proxy_auth"
private const val PREF_CLIENT_CERT_ALIAS = "client_cert_alias"

internal data class ClientCertSnapshot(
  val alias: String?,
  val valid: Boolean,
  val subject: String?,
  val issuer: String?,
  val notAfterEpochMs: Long?
)

internal data class CookieStatusSnapshot(
  val hasCookies: Boolean,
  val hasAuthentikProxyCookie: Boolean,
  val cookieNames: List<String>
)

internal data class LoadedClientCredentials(
  val alias: String,
  val privateKey: PrivateKey,
  val chain: Array<X509Certificate>
)

/**
 * Installs a shared React Native OkHttpClientFactory that:
 * 1) Presents the user-selected Android KeyChain client certificate (mTLS) when a server requests one.
 * 2) Bridges OkHttp cookies directly to Android WebView's CookieManager so ForwardAuth proxy cookies
 *    (such as Authentik's `authentik_proxy_*`) acquired in ProxyAuthActivity are sent on every
 *    fetch(), WebSocket, expo-image, and preview tunnel request.
 */
object T3ProxyAuthNetwork {
  @Volatile private var appContext: Context? = null
  @Volatile private var installed = false
  @Volatile private var selectedAlias: String? = null
  @Volatile private var cachedCredentials: LoadedClientCredentials? = null

  private val credentialsLock = Any()
  private val trackedClients = CopyOnWriteArrayList<WeakReference<OkHttpClient>>()

  private val platformTrustManager: X509TrustManager by lazy {
    val factory = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
    factory.init(null as KeyStore?)
    factory.trustManagers.filterIsInstance<X509TrustManager>().firstOrNull()
      ?: error("No platform X509TrustManager available.")
  }

  private val keyManager = T3ClientCertKeyManager()
  private val sslSocketFactory = DynamicSSLSocketFactory { buildSslContext().socketFactory }

  fun install(context: Context) {
    val application = context.applicationContext
    appContext = application
    if (installed) return
    synchronized(this) {
      if (installed) return
      selectedAlias = readStoredAlias(application)
      OkHttpClientProvider.setOkHttpClientFactory(
        object : OkHttpClientFactory {
          override fun createNewNetworkModuleClient(): OkHttpClient {
            val cookieJarContainer = ReactCookieJarContainer().apply {
              setCookieJar(WebViewCookieJar())
            }
            val built = OkHttpClientProvider.createClientBuilder(application)
              .connectTimeout(0, TimeUnit.MILLISECONDS)
              .readTimeout(0, TimeUnit.MILLISECONDS)
              .writeTimeout(0, TimeUnit.MILLISECONDS)
              .cookieJar(cookieJarContainer)
              .sslSocketFactory(sslSocketFactory, platformTrustManager)
              .build()
            trackClient(built)
            return built
          }
        }
      )
      installed = true
    }
  }

  fun getClientCertAlias(context: Context): String? {
    val application = context.applicationContext
    appContext = application
    val cached = selectedAlias
    if (cached != null) return cached
    return readStoredAlias(application).also { selectedAlias = it }
  }

  fun setClientCertAlias(context: Context, alias: String?) {
    val application = context.applicationContext
    appContext = application
    val normalized = alias?.trim()?.takeIf { it.isNotEmpty() }
    val prefs = application.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    if (normalized == null) {
      prefs.edit().remove(PREF_CLIENT_CERT_ALIAS).apply()
    } else {
      prefs.edit().putString(PREF_CLIENT_CERT_ALIAS, normalized).apply()
    }
    selectedAlias = normalized
    resetNetworkState()
  }

  /**
   * Must be called on a background thread because KeyChain Binder IPC forbids main-thread calls.
   */
  internal fun loadSelectedCredentials(context: Context): LoadedClientCredentials? {
    val alias = getClientCertAlias(context) ?: return null
    return loadCredentialsForAlias(context, alias)
  }

  /**
   * Must be called on a background thread.
   */
  internal fun loadCredentialsForAlias(context: Context, alias: String): LoadedClientCredentials? {
    synchronized(credentialsLock) {
      val cached = cachedCredentials
      if (cached != null && cached.alias == alias) {
        return cached
      }
    }
    return try {
      val application = context.applicationContext
      val privateKey = KeyChain.getPrivateKey(application, alias) ?: return null
      val chain = KeyChain.getCertificateChain(application, alias)
      if (chain.isNullOrEmpty()) return null
      val loaded = LoadedClientCredentials(alias = alias, privateKey = privateKey, chain = chain)
      synchronized(credentialsLock) {
        if (selectedAlias == alias) {
          cachedCredentials = loaded
        }
      }
      loaded
    } catch (error: Exception) {
      Log.w(TAG, "Failed to load KeyChain client certificate for alias '$alias'", error)
      null
    }
  }

  /**
   * Must be called on a background thread.
   */
  internal fun readClientCertSnapshot(context: Context): ClientCertSnapshot {
    val alias = getClientCertAlias(context)
      ?: return ClientCertSnapshot(
        alias = null,
        valid = false,
        subject = null,
        issuer = null,
        notAfterEpochMs = null
      )
    val loaded = loadCredentialsForAlias(context, alias)
      ?: return ClientCertSnapshot(
        alias = alias,
        valid = false,
        subject = null,
        issuer = null,
        notAfterEpochMs = null
      )
    val leaf = loaded.chain.firstOrNull()
    return ClientCertSnapshot(
      alias = alias,
      valid = true,
      subject = leaf?.subjectX500Principal?.name,
      issuer = leaf?.issuerX500Principal?.name,
      notAfterEpochMs = leaf?.notAfter?.time
    )
  }

  internal fun readCookieStatus(url: String): CookieStatusSnapshot {
    val rawCookies = runCatching { CookieManager.getInstance().getCookie(url) }.getOrNull()
    if (rawCookies.isNullOrBlank()) {
      return CookieStatusSnapshot(
        hasCookies = false,
        hasAuthentikProxyCookie = false,
        cookieNames = emptyList()
      )
    }
    val names = rawCookies
      .split(";")
      .mapNotNull { entry ->
        val idx = entry.indexOf('=')
        if (idx <= 0) null else entry.substring(0, idx).trim().takeIf { it.isNotEmpty() }
      }
      .distinct()
    val hasAuthentik = names.any { name ->
      name.startsWith("authentik_proxy", ignoreCase = true) ||
        name.startsWith("ak_proxy", ignoreCase = true)
    }
    return CookieStatusSnapshot(
      hasCookies = names.isNotEmpty(),
      hasAuthentikProxyCookie = hasAuthentik,
      cookieNames = names
    )
  }

  internal fun clearProxyCookies(onDone: () -> Unit) {
    val finish = {
      resetNetworkState()
      onDone()
    }
    val manager = runCatching { CookieManager.getInstance() }.getOrNull()
    if (manager == null) {
      finish()
      return
    }
    Handler(Looper.getMainLooper()).post {
      runCatching {
        manager.removeAllCookies {
          runCatching { manager.flush() }
          finish()
        }
      }.onFailure {
        finish()
      }
    }
  }

  internal fun resetNetworkState() {
    synchronized(credentialsLock) {
      cachedCredentials = null
    }
    // Replacing the SSLContext drops any cached TLS session resumption state so newly selected
    // client certificates are negotiated immediately on the next handshake.
    sslSocketFactory.rotate()
    val stale = mutableListOf<WeakReference<OkHttpClient>>()
    for (ref in trackedClients) {
      val client = ref.get()
      if (client == null) {
        stale.add(ref)
      } else {
        runCatching { client.connectionPool.evictAll() }
      }
    }
    if (stale.isNotEmpty()) {
      trackedClients.removeAll(stale.toSet())
    }
    runCatching { OkHttpClientProvider.getOkHttpClient().connectionPool.evictAll() }
    Handler(Looper.getMainLooper()).post {
      runCatching { WebView.clearClientCertPreferences(null) }
    }
  }

  private fun trackClient(client: OkHttpClient) {
    trackedClients.removeAll { it.get() == null }
    trackedClients.add(WeakReference(client))
  }

  private fun readStoredAlias(context: Context): String? =
    context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      .getString(PREF_CLIENT_CERT_ALIAS, null)
      ?.trim()
      ?.takeIf { it.isNotEmpty() }

  private fun buildSslContext(): SSLContext {
    val sslContext = SSLContext.getInstance("TLS")
    sslContext.init(arrayOf(keyManager), arrayOf(platformTrustManager), null)
    return sslContext
  }

  /**
   * Must be called on a background thread. Returns loaded credentials only if they satisfy any
   * key-type and issuer constraints sent by the server's TLS CertificateRequest.
   */
  internal fun loadMatchingSelectedCredentials(
    context: Context,
    keyTypes: Array<out String>?,
    issuers: Array<out Principal>?
  ): LoadedClientCredentials? {
    val loaded = loadSelectedCredentials(context) ?: return null
    if (!matchesKeyTypes(loaded, keyTypes)) return null
    if (!matchesIssuers(loaded, issuers)) return null
    return loaded
  }

  private fun matchesKeyTypes(
    loaded: LoadedClientCredentials,
    keyTypes: Array<out String>?
  ): Boolean {
    if (keyTypes.isNullOrEmpty()) return true
    val keyAlgorithm = (loaded.chain.firstOrNull()?.publicKey?.algorithm
      ?: loaded.privateKey.algorithm).uppercase()
    return keyTypes.any { requested ->
      val normalized = requested.uppercase()
      normalized == keyAlgorithm ||
        (keyAlgorithm.startsWith("EC") && normalized.startsWith("EC")) ||
        (keyAlgorithm == "RSA" && normalized.startsWith("RSA"))
    }
  }

  private fun matchesIssuers(
    loaded: LoadedClientCredentials,
    issuers: Array<out Principal>?
  ): Boolean {
    if (issuers.isNullOrEmpty()) return true
    return loaded.chain.any { cert ->
      issuers.any { issuer ->
        issuer == cert.issuerX500Principal || issuer == cert.subjectX500Principal
      }
    }
  }

  private class T3ClientCertKeyManager : X509ExtendedKeyManager() {
    override fun getClientAliases(keyType: String?, issuers: Array<out Principal>?): Array<String>? {
      val alias = resolveMatchingAlias(
        keyTypes = keyType?.let { arrayOf(it) },
        issuers = issuers
      )
      return alias?.let { arrayOf(it) }
    }

    override fun chooseClientAlias(
      keyType: Array<out String>?,
      issuers: Array<out Principal>?,
      socket: Socket?
    ): String? = resolveMatchingAlias(keyType, issuers)

    override fun chooseEngineClientAlias(
      keyType: Array<out String>?,
      issuers: Array<out Principal>?,
      engine: SSLEngine?
    ): String? = resolveMatchingAlias(keyType, issuers)

    override fun getServerAliases(keyType: String?, issuers: Array<out Principal>?): Array<String>? =
      null

    override fun chooseServerAlias(
      keyType: String?,
      issuers: Array<out Principal>?,
      socket: Socket?
    ): String? = null

    override fun chooseEngineServerAlias(
      keyType: String?,
      issuers: Array<out Principal>?,
      engine: SSLEngine?
    ): String? = null

    override fun getCertificateChain(alias: String?): Array<X509Certificate>? {
      val context = appContext ?: return null
      val target = alias ?: return null
      return loadCredentialsForAlias(context, target)?.chain
    }

    override fun getPrivateKey(alias: String?): PrivateKey? {
      val context = appContext ?: return null
      val target = alias ?: return null
      return loadCredentialsForAlias(context, target)?.privateKey
    }

    private fun resolveMatchingAlias(
      keyTypes: Array<out String>?,
      issuers: Array<out Principal>?
    ): String? {
      val context = appContext ?: return null
      return loadMatchingSelectedCredentials(context, keyTypes, issuers)?.alias
    }
  }
}

private class DynamicSSLSocketFactory(
  private val factoryBuilder: () -> SSLSocketFactory
) : SSLSocketFactory() {
  @Volatile private var delegate: SSLSocketFactory = factoryBuilder()

  fun rotate() {
    delegate = factoryBuilder()
  }

  override fun getDefaultCipherSuites(): Array<String> = delegate.defaultCipherSuites

  override fun getSupportedCipherSuites(): Array<String> = delegate.supportedCipherSuites

  override fun createSocket(): Socket = delegate.createSocket()

  override fun createSocket(s: Socket?, host: String?, port: Int, autoClose: Boolean): Socket =
    delegate.createSocket(s, host, port, autoClose)

  override fun createSocket(host: String?, port: Int): Socket = delegate.createSocket(host, port)

  override fun createSocket(
    host: String?,
    port: Int,
    localHost: InetAddress?,
    localPort: Int
  ): Socket = delegate.createSocket(host, port, localHost, localPort)

  override fun createSocket(host: InetAddress?, port: Int): Socket =
    delegate.createSocket(host, port)

  override fun createSocket(
    address: InetAddress?,
    port: Int,
    localAddress: InetAddress?,
    localPort: Int
  ): Socket = delegate.createSocket(address, port, localAddress, localPort)
}

private class WebViewCookieJar : CookieJar {
  override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) {
    if (cookies.isEmpty()) return
    val manager = runCatching { CookieManager.getInstance() }.getOrNull() ?: return
    val urlString = url.toString()
    for (cookie in cookies) {
      runCatching { manager.setCookie(urlString, cookie.toString()) }
    }
    runCatching { manager.flush() }
  }

  override fun loadForRequest(url: HttpUrl): List<Cookie> {
    val manager = runCatching { CookieManager.getInstance() }.getOrNull() ?: return emptyList()
    val raw = runCatching { manager.getCookie(url.toString()) }.getOrNull()
    if (raw.isNullOrBlank()) return emptyList()
    val parsed = mutableListOf<Cookie>()
    for (part in raw.split(";")) {
      val idx = part.indexOf('=')
      if (idx <= 0) continue
      val name = part.substring(0, idx).trim()
      val value = part.substring(idx + 1).trim()
      if (name.isEmpty()) continue
      runCatching {
        Cookie.Builder()
          .name(name)
          .value(value)
          .domain(url.host)
          .build()
      }.getOrNull()?.let { parsed.add(it) }
    }
    return parsed
  }
}
