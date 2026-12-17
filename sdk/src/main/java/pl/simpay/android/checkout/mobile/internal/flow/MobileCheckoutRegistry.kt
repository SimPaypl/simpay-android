package pl.simpay.android.checkout.mobile.internal.flow

import pl.simpay.android.checkout.mobile.CheckoutResult
import pl.simpay.android.checkout.mobile.SimPayMobileApi
import pl.simpay.android.checkout.mobile.TransactionOrder
import java.util.concurrent.ConcurrentHashMap

/**
 * Holds non-parcelable collaborators of an in-flight mobile checkout.
 *
 * Entries live only in memory, so no token, API key, order data or callback survives
 * the process. After process death the registry is empty and the integrator supplies
 * the API and the result receiver again through `SimPayMobileCheckout.restore`.
 */
internal object MobileCheckoutRegistry {

    /** Everything the sheet needs that cannot be passed through a Bundle. */
    data class PendingCheckout(
        val api: SimPayMobileApi,
        /** Null for a checkout restored after process death, which never creates. */
        val order: TransactionOrder?,
        val merchantDisplayName: String,
        val callback: (CheckoutResult) -> Unit
    )

    private val pendingCheckouts = ConcurrentHashMap<String, PendingCheckout>()

    fun put(checkoutId: String, pendingCheckout: PendingCheckout) {
        pendingCheckouts[checkoutId] = pendingCheckout
    }

    fun find(checkoutId: String): PendingCheckout? = pendingCheckouts[checkoutId]

    /** Removes the entry and reports the result exactly once. */
    fun finish(checkoutId: String, result: CheckoutResult): Boolean {
        val pending = pendingCheckouts.remove(checkoutId) ?: return false
        pending.callback(result)
        return true
    }

    /** Simulates the empty registry of a restarted process. Tests only. */
    internal fun clear() {
        pendingCheckouts.clear()
    }
}
