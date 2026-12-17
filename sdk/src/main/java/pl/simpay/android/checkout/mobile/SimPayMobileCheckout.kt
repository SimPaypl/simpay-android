package pl.simpay.android.checkout.mobile

import androidx.fragment.app.FragmentActivity
import pl.simpay.android.checkout.mobile.internal.flow.MobileCheckoutRegistry
import pl.simpay.android.checkout.mobile.internal.network.HttpMobileSdkApi
import pl.simpay.android.checkout.mobile.internal.ui.SimPayCheckoutSheetFragment
import java.util.UUID

/**
 * Entry point of the mobile checkout.
 *
 * The SDK fetches channels, creates the transaction, handles BLIK Level 0 and redirect
 * channels, and always verifies the transaction status before reporting success.
 *
 * The access session is supplied by a [MobileSessionProvider]: the session endpoint
 * requires the merchant API key, which must stay on the merchant backend.
 */
class SimPayMobileCheckout private constructor(
    private val merchantDisplayName: String,
    private val api: SimPayMobileApi
) {

    constructor(
        configuration: SimPayMobileConfiguration,
        sessionProvider: MobileSessionProvider
    ) : this(
        merchantDisplayName = configuration.merchantDisplayName,
        api = HttpMobileSdkApi(configuration, sessionProvider)
    )

    /**
     * Presents the payment sheet.
     *
     * Requires a FragmentActivity because the flow keeps its state in a ViewModel and
     * remembers the transaction id in saved state.
     *
     * Call [restore] from the same activity's `onCreate`, otherwise a sheet recreated
     * after process death cannot report its result.
     *
     * The result is never proof of payment. The merchant backend must confirm the
     * payment from the SimPay webhook before releasing goods.
     */
    fun present(
        activity: FragmentActivity,
        order: TransactionOrder,
        onResult: (CheckoutResult) -> Unit
    ) {
        if (activity.supportFragmentManager.isStateSaved) {
            onResult(
                CheckoutResult.Failed(
                    error = MobileCheckoutError.Internal,
                    message = "Cannot present the sheet while state is saved"
                )
            )
            return
        }

        // Guards against repeated taps opening several sheets.
        if (activity.supportFragmentManager.findFragmentByTag(FRAGMENT_TAG) != null) {
            return
        }

        val checkoutId = UUID.randomUUID().toString()
        MobileCheckoutRegistry.put(
            checkoutId = checkoutId,
            pendingCheckout = MobileCheckoutRegistry.PendingCheckout(
                api = api,
                order = order,
                merchantDisplayName = merchantDisplayName,
                callback = onResult
            )
        )

        SimPayCheckoutSheetFragment
            .newInstance(checkoutId, order)
            .show(activity.supportFragmentManager, FRAGMENT_TAG)
    }

    /**
     * Reconnects a sheet that Android recreated, and returns whether there was one.
     *
     * Call it from `onCreate` of the activity that called [present], after
     * `super.onCreate`, every time the activity is created. It is a no-op when no sheet
     * is shown.
     *
     * - After a rotation the sheet keeps running; [onResult] replaces the previous
     *   receiver, so the result reaches the new activity.
     * - After process death nothing but the transaction id survived. The sheet fetches
     *   a fresh session from this checkout's [MobileSessionProvider] and checks the
     *   status of the same transaction. It never creates a second transaction and
     *   never sends a BLIK code again.
     * - If the process died while the transaction was being created, the outcome is
     *   unknown: [onResult] receives [CheckoutResult.Failed] with
     *   [MobileCheckoutError.Indeterminate] and nothing is retried. Check the order on
     *   your backend before offering another payment.
     * - If nothing had been started, [onResult] receives [CheckoutResult.Cancelled].
     *
     * Use [presentedCheckout] first when building this checkout needs data from the
     * order, for example a session provider bound to one order id.
     */
    fun restore(
        activity: FragmentActivity,
        onResult: (CheckoutResult) -> Unit
    ): Boolean {
        val sheet = findSheet(activity) ?: return false
        val checkoutId = sheet.checkoutIdArgument() ?: return false

        val running = MobileCheckoutRegistry.find(checkoutId)
        MobileCheckoutRegistry.put(
            checkoutId = checkoutId,
            pendingCheckout = MobileCheckoutRegistry.PendingCheckout(
                // A sheet still running in this process keeps the API it started with.
                api = running?.api ?: api,
                order = running?.order,
                merchantDisplayName = running?.merchantDisplayName ?: merchantDisplayName,
                callback = onResult
            )
        )
        sheet.onCheckoutRestored()
        return true
    }

    companion object {
        private const val FRAGMENT_TAG = "simpay_checkout_sheet"

        /**
         * Runs the checkout against a supplied [SimPayMobileApi], for demos and tests
         * that substitute a fake. The SDK never falls back to a fake on its own.
         */
        fun withApi(
            configuration: SimPayMobileConfiguration,
            api: SimPayMobileApi
        ): SimPayMobileCheckout = SimPayMobileCheckout(
            merchantDisplayName = configuration.merchantDisplayName,
            api = api
        )

        /**
         * Describes the sheet shown in [activity], or returns null when there is none.
         *
         * Lets the activity rebuild the right [SimPayMobileCheckout] before calling
         * [restore], for example a session provider for the order in
         * [PresentedCheckout.control].
         */
        fun presentedCheckout(activity: FragmentActivity): PresentedCheckout? =
            findSheet(activity)?.let { sheet -> PresentedCheckout(control = sheet.controlArgument()) }

        private fun findSheet(activity: FragmentActivity): SimPayCheckoutSheetFragment? =
            activity.supportFragmentManager.findFragmentByTag(FRAGMENT_TAG) as? SimPayCheckoutSheetFragment
    }
}

/**
 * A payment sheet that is shown, possibly recreated by Android after process death.
 *
 * Carries only the merchant reference passed in [TransactionOrder.control], never the
 * session, the API key or payer data.
 */
data class PresentedCheckout(
    /** [TransactionOrder.control] of the order the sheet was presented for. */
    val control: String?
)
