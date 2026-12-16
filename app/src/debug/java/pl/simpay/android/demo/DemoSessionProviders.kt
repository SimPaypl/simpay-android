package pl.simpay.android.demo

import pl.simpay.android.checkout.mobile.SimPayMobileCheckout
import pl.simpay.android.checkout.mobile.SimPayMobileConfiguration
import pl.simpay.android.checkout.mobile.debug.SimPayDebugEnvironment
import pl.simpay.android.demo.debug.DebugApiKeySessionProvider

/**
 * Debug variant.
 *
 * The `SIMPAY_*` fields below exist in the debug `BuildConfig` only (see
 * `app/build.gradle.kts`), so a release build has no field the merchant API key could
 * be compiled into, and this file is the only code that reads them.
 */
object DemoSessionProviders {

    /**
     * Creates the session in the app with the merchant API key, purely so the SDK can be
     * exercised against the API without a backend. Null unless all three
     * `simpay.*` values are present in `local.properties`.
     */
    fun apiKeyCheckout(merchantDisplayName: String): SimPayMobileCheckout? {
        val serviceId = BuildConfig.SIMPAY_SERVICE_ID
        val apiKey = BuildConfig.SIMPAY_API_KEY
        val payerIp = BuildConfig.SIMPAY_PAYER_IP
        if (serviceId.isBlank() || apiKey.isBlank() || payerIp.isBlank()) {
            return null
        }
        return SimPayMobileCheckout(
            configuration = SimPayMobileConfiguration(serviceId, merchantDisplayName),
            sessionProvider = DebugApiKeySessionProvider(
                baseUrl = SimPayMobileConfiguration.PRODUCTION_BASE_URL,
                serviceId = serviceId,
                apiKey = apiKey,
                payerIp = payerIp
            )
        )
    }

    /**
     * SDK configuration for the backend mode. `demo.simpayBaseUrl` points the SDK at the
     * local SimPay stub of `examples/merchant-backend`; without it the SDK talks to the
     * production API, as in a release build.
     */
    fun configuration(serviceId: String, merchantDisplayName: String): SimPayMobileConfiguration {
        val baseUrl = BuildConfig.DEMO_SIMPAY_BASE_URL
        return if (baseUrl.isBlank()) {
            SimPayMobileConfiguration(serviceId, merchantDisplayName)
        } else {
            SimPayDebugEnvironment.configuration(serviceId, merchantDisplayName, baseUrl)
        }
    }
}
