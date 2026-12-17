package pl.simpay.android.demo

import android.os.Bundle
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import pl.simpay.android.checkout.mobile.CheckoutResult
import pl.simpay.android.checkout.mobile.SimPayApiException
import pl.simpay.android.checkout.mobile.SimPayMobileCheckout
import pl.simpay.android.checkout.mobile.TransactionOrder
import pl.simpay.android.checkout.mobile.TransactionReturns
import pl.simpay.android.demo.backend.BackendOrder
import pl.simpay.android.demo.backend.BackendSessionProvider
import pl.simpay.android.demo.backend.MerchantBackendClient
import java.math.BigDecimal
import java.text.NumberFormat
import java.util.Locale

/** The single item the demo shop sells. */
object DemoCart {

    const val PRODUCT_NAME = "Słuchawki bezprzewodowe"

    /** Product id in the catalog of the example backend. */
    const val PRODUCT_ID = "headphones"

    /** Order id used offline and in API key mode, where no backend creates orders. */
    const val LOCAL_ORDER_ID = "zamowienie-2451"

    /**
     * Display only. With a backend the price is the backend's, and the backend compares
     * the webhook amount with its order before releasing it.
     */
    val AMOUNT: BigDecimal = BigDecimal("1.00")

    fun formattedAmount(): String = NumberFormat
        .getCurrencyInstance(Locale.forLanguageTag("pl-PL"))
        .format(AMOUNT)
}

/** What the merchant backend says about the order after the sheet closed. */
enum class ServerConfirmation {
    /** The backend verified the SimPay notification: the order may be released. */
    Paid,

    /** No verified notification yet. The order stays open; never treat it as paid. */
    NotYet
}

/**
 * Everything an integrator has to write to open the sheet.
 *
 * Three modes, chosen by `local.properties` (see README, section "Demo app"):
 * - **backend** (`demo.backendUrl`): the order and the session come from the merchant
 *   backend in `examples/merchant-backend`. This is how a real app works.
 * - **API key** (debug only, `simpay.*`): the app creates the session itself. Never in
 *   a production app.
 * - **offline** (default): [FakeMobileSdkApi], no network.
 */
object DemoCheckout {

    /**
     * Must match the intent filter of DemoReturnActivity in the manifest **and** the
     * deep link scheme registered in the merchant panel.
     * The gateway drops a redirect to a scheme it was not told about.
     */
    private const val RETURN_DEEP_LINK = "simpay-demo://payment-return"

    private const val MERCHANT_NAME = "Sklep SimPay"

    private val returns = TransactionReturns(
        success = "$RETURN_DEEP_LINK?result=success",
        failure = "$RETURN_DEEP_LINK?result=failure"
    )

    /**
     * Opens the sheet. [onResult] reports what the payer saw; in backend mode
     * [onServerConfirmation] then reports what the backend decided, which is the only
     * answer that counts.
     */
    fun present(
        activity: FragmentActivity,
        onResult: (CheckoutResult) -> Unit,
        onServerConfirmation: (ServerConfirmation) -> Unit = {}
    ) {
        if (BuildConfig.DEMO_BACKEND_URL.isNotBlank()) {
            presentWithBackend(activity, onResult, onServerConfirmation)
            return
        }

        localCheckout().present(activity, localOrder(), onResult)
    }

    /**
     * Reconnects a sheet that Android recreated, after a rotation or after the process
     * was killed while the payer was in the bank or the browser. Called from
     * `onCreate` every time; does nothing when no sheet is shown.
     *
     * The SDK keeps no API key, token or callback across process death, so the app
     * builds the same checkout again and hands over a new result receiver.
     */
    fun restore(
        activity: FragmentActivity,
        savedInstanceState: Bundle?,
        onResult: (CheckoutResult) -> Unit,
        onServerConfirmation: (ServerConfirmation) -> Unit = {}
    ) {
        val presented = SimPayMobileCheckout.presentedCheckout(activity) ?: return

        if (BuildConfig.DEMO_BACKEND_URL.isBlank()) {
            localCheckout().restore(activity, onResult)
            return
        }

        // The order id travels in `control`; the service id is public and kept by the
        // app itself, so the session provider can be rebuilt without a network call.
        val orderId = presented.control
        val serviceId = savedInstanceState?.getString(KEY_SERVICE_ID)
        if (orderId == null || serviceId == null) {
            return
        }
        lastServiceId = serviceId
        val client = backendClient()
        backendCheckout(client, serviceId, orderId)
            .restore(activity, withServerConfirmation(activity, client, orderId, onResult, onServerConfirmation))
    }

    /** Keeps the public service id of the order being paid, for [restore]. */
    fun saveState(outState: Bundle) {
        lastServiceId?.let { outState.putString(KEY_SERVICE_ID, it) }
    }

    private var lastServiceId: String? = null

    private fun localCheckout(): SimPayMobileCheckout =
        DemoSessionProviders.apiKeyCheckout(MERCHANT_NAME) ?: SimPayMobileCheckout.withApi(
            // Explicit substitution of the API; the SDK never falls back to a fake itself.
            DemoSessionProviders.configuration(serviceId = "00000000", merchantDisplayName = MERCHANT_NAME),
            FakeMobileSdkApi()
        )

    private fun backendClient() = MerchantBackendClient(
        baseUrl = BuildConfig.DEMO_BACKEND_URL,
        userToken = BuildConfig.DEMO_BACKEND_USER_TOKEN
    )

    private fun backendCheckout(
        client: MerchantBackendClient,
        serviceId: String,
        orderId: String
    ) = SimPayMobileCheckout(
        configuration = DemoSessionProviders.configuration(serviceId, MERCHANT_NAME),
        sessionProvider = BackendSessionProvider(client, orderId)
    )

    /** Passes the sheet's result on, then asks the backend, whose answer is the one that counts. */
    private fun withServerConfirmation(
        activity: FragmentActivity,
        client: MerchantBackendClient,
        orderId: String,
        onResult: (CheckoutResult) -> Unit,
        onServerConfirmation: (ServerConfirmation) -> Unit
    ): (CheckoutResult) -> Unit = { result ->
        onResult(result)
        if (result != CheckoutResult.Cancelled) {
            activity.lifecycleScope.launch {
                onServerConfirmation(awaitServerConfirmation(client, orderId))
            }
        }
    }

    private fun presentWithBackend(
        activity: FragmentActivity,
        onResult: (CheckoutResult) -> Unit,
        onServerConfirmation: (ServerConfirmation) -> Unit
    ) {
        val client = backendClient()

        activity.lifecycleScope.launch {
            // 1. The backend creates the order and fixes its price.
            val order = try {
                client.createOrder(DemoCart.PRODUCT_ID)
            } catch (exception: SimPayApiException) {
                onResult(CheckoutResult.Failed(error = exception.error, message = exception.message))
                return@launch
            }

            // 2. The SDK asks the backend for a session for this order whenever it needs one.
            lastServiceId = order.serviceId
            val checkout = backendCheckout(client, order.serviceId, order.orderId)

            // 3. Only the backend, after the verified notification, says "paid".
            checkout.present(
                activity,
                order.toTransactionOrder(),
                withServerConfirmation(activity, client, order.orderId, onResult, onServerConfirmation)
            )
        }
    }

    /** Short polling for the demo; a real app would also learn it from a push or on next start. */
    private suspend fun awaitServerConfirmation(
        client: MerchantBackendClient,
        orderId: String
    ): ServerConfirmation {
        repeat(CONFIRMATION_ATTEMPTS) {
            val paid = try {
                client.getOrder(orderId).isPaid
            } catch (_: SimPayApiException) {
                false
            }
            if (paid) {
                return ServerConfirmation.Paid
            }
            delay(CONFIRMATION_INTERVAL_MS)
        }
        return ServerConfirmation.NotYet
    }

    private fun BackendOrder.toTransactionOrder() = TransactionOrder(
        amount = amount,
        currency = currency,
        description = description,
        // The backend finds its order by this value in the notification.
        control = orderId,
        customerEmail = customerEmail,
        // Direct channels require a country code matching the currency.
        customerCountryCode = "PL",
        // Handled by DemoReturnActivity, so the payer comes back to the app
        // instead of being left in a browser tab.
        returns = returns
    )

    private fun localOrder() = TransactionOrder(
        amount = DemoCart.AMOUNT,
        currency = "PLN",
        description = DemoCart.PRODUCT_NAME,
        control = DemoCart.LOCAL_ORDER_ID,
        customerEmail = "demo@example.com",
        customerCountryCode = "PL",
        returns = returns
    )

    private const val KEY_SERVICE_ID = "demo_service_id"
    private const val CONFIRMATION_ATTEMPTS = 15
    private const val CONFIRMATION_INTERVAL_MS = 2_000L
}
