package expo.modules.t3proxyauth

import android.app.Application
import android.content.Context
import expo.modules.core.interfaces.ApplicationLifecycleListener
import expo.modules.core.interfaces.Package

class T3ProxyAuthPackage : Package {
  override fun createApplicationLifecycleListeners(
    context: Context?
  ): List<ApplicationLifecycleListener> = listOf(
    object : ApplicationLifecycleListener {
      override fun onCreate(application: Application) {
        T3ProxyAuthNetwork.install(application)
      }
    }
  )
}
