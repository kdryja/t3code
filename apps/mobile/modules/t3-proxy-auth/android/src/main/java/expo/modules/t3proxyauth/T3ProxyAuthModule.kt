package expo.modules.t3proxyauth

import android.app.Activity
import android.content.Intent
import android.security.KeyChain
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

private const val REQUEST_CODE_PROXY_AUTH = 7391

class T3ProxyAuthModule : Module() {
  private var authSessionPromise: Promise? = null

  @Suppress("DEPRECATION")
  override fun definition() = ModuleDefinition {
    Name("T3ProxyAuth")

    AsyncFunction("getClientCertInfo").Coroutine {
      val context = appContext.reactContext ?: error("The app is not active.")
      T3ProxyAuthNetwork.install(context)
      withContext(Dispatchers.IO) {
        snapshotToMap(T3ProxyAuthNetwork.readClientCertSnapshot(context))
      }
    }

    AsyncFunction("chooseClientCert") { host: String?, promise: Promise ->
      val activity = appContext.currentActivity ?: error("The app is not active.")
      T3ProxyAuthNetwork.install(activity)
      val currentAlias = T3ProxyAuthNetwork.getClientCertAlias(activity)
      val normalizedHost = host?.trim()?.takeIf { it.isNotEmpty() }
      KeyChain.choosePrivateKeyAlias(
        activity,
        { chosenAlias ->
          if (chosenAlias.isNullOrBlank()) {
            promise.resolve(null)
            return@choosePrivateKeyAlias
          }
          T3ProxyAuthNetwork.setClientCertAlias(activity, chosenAlias)
          Thread {
            val snapshot = T3ProxyAuthNetwork.readClientCertSnapshot(activity)
            promise.resolve(snapshotToMap(snapshot))
          }.start()
        },
        null,
        null,
        normalizedHost,
        -1,
        currentAlias
      )
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("clearClientCert").Coroutine {
      val context = appContext.reactContext ?: error("The app is not active.")
      T3ProxyAuthNetwork.install(context)
      T3ProxyAuthNetwork.setClientCertAlias(context, null)
      snapshotToMap(
        ClientCertSnapshot(
          alias = null,
          valid = false,
          subject = null,
          issuer = null,
          notAfterEpochMs = null
        )
      )
    }

    AsyncFunction("getCookieStatus").Coroutine { url: String ->
      val context = appContext.reactContext ?: error("The app is not active.")
      T3ProxyAuthNetwork.install(context)
      withContext(Dispatchers.IO) {
        val status = T3ProxyAuthNetwork.readCookieStatus(url)
        mapOf(
          "hasCookies" to status.hasCookies,
          "hasAuthentikProxyCookie" to status.hasAuthentikProxyCookie,
          "cookieNames" to status.cookieNames
        )
      }
    }

    AsyncFunction("clearProxyCookies") { promise: Promise ->
      val context = appContext.reactContext ?: error("The app is not active.")
      T3ProxyAuthNetwork.install(context)
      T3ProxyAuthNetwork.clearProxyCookies {
        promise.resolve(true)
      }
    }

    AsyncFunction("openAuthSession") {
      mode: String,
      startUrl: String,
      targetHost: String?,
      callbackScheme: String?,
      promise: Promise ->
      check(authSessionPromise == null) { "A proxy sign-in window is already open." }
      val activity = appContext.currentActivity ?: error("The app is not active.")
      T3ProxyAuthNetwork.install(activity)
      val intent = Intent(activity, ProxyAuthActivity::class.java).apply {
        putExtra(ProxyAuthActivity.EXTRA_MODE, mode)
        putExtra(ProxyAuthActivity.EXTRA_START_URL, startUrl)
        putExtra(ProxyAuthActivity.EXTRA_TARGET_HOST, targetHost)
        putExtra(ProxyAuthActivity.EXTRA_CALLBACK_SCHEME, callbackScheme)
      }
      authSessionPromise = promise
      try {
        activity.startActivityForResult(intent, REQUEST_CODE_PROXY_AUTH)
      } catch (error: Exception) {
        authSessionPromise = null
        throw error
      }
    }.runOnQueue(Queues.MAIN)

    OnActivityResult { _, payload ->
      if (payload.requestCode != REQUEST_CODE_PROXY_AUTH) return@OnActivityResult
      val pending = authSessionPromise ?: return@OnActivityResult
      authSessionPromise = null
      if (payload.resultCode == Activity.RESULT_OK) {
        val data = payload.data
        pending.resolve(
          mapOf(
            "status" to "success",
            "url" to data?.getStringExtra(ProxyAuthActivity.EXTRA_CALLBACK_URL),
            "hasCookies" to (data?.getBooleanExtra(ProxyAuthActivity.EXTRA_HAS_COOKIES, false) ?: false),
            "hasAuthentikProxyCookie" to (
              data?.getBooleanExtra(ProxyAuthActivity.EXTRA_HAS_AUTHENTIK_COOKIE, false) ?: false
            )
          )
        )
      } else {
        pending.resolve(
          mapOf(
            "status" to "cancelled",
            "url" to null,
            "hasCookies" to false,
            "hasAuthentikProxyCookie" to false
          )
        )
      }
    }
  }
}

private fun snapshotToMap(snapshot: ClientCertSnapshot): Map<String, Any?> = mapOf(
  "alias" to snapshot.alias,
  "valid" to snapshot.valid,
  "subject" to snapshot.subject,
  "issuer" to snapshot.issuer,
  "notAfterEpochMs" to snapshot.notAfterEpochMs?.toDouble()
)
