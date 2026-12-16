package pl.simpay.android.demo.backend

import pl.simpay.android.checkout.mobile.MobileSdkSession
import pl.simpay.android.checkout.mobile.MobileSessionProvider

/**
 * Supplies the SDK with sessions issued by the merchant backend for one order.
 *
 * The SDK calls this again when the token expires mid-checkout (HTTP 401); every call
 * asks the backend for a fresh token, and the backend checks again that the order is
 * the user's and still unpaid.
 */
class BackendSessionProvider(
    private val client: MerchantBackendClient,
    private val orderId: String
) : MobileSessionProvider {

    override suspend fun provideSession(): MobileSdkSession = client.createMobileSession(orderId)
}
