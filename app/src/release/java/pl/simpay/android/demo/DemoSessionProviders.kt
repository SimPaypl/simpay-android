package pl.simpay.android.demo

import pl.simpay.android.checkout.mobile.SimPayMobileCheckout
import pl.simpay.android.checkout.mobile.SimPayMobileConfiguration

/**
 * Release variant: the demo never accepts a merchant API key, and its `BuildConfig`
 * does not even have a field for one. The session comes from the merchant backend.
 */
object DemoSessionProviders {

    @Suppress("UNUSED_PARAMETER")
    fun apiKeyCheckout(merchantDisplayName: String): SimPayMobileCheckout? = null

    fun configuration(serviceId: String, merchantDisplayName: String): SimPayMobileConfiguration =
        SimPayMobileConfiguration(serviceId, merchantDisplayName)
}
