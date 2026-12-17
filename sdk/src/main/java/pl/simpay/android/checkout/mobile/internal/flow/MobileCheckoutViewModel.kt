package pl.simpay.android.checkout.mobile.internal.flow

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.createSavedStateHandle
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import pl.simpay.android.checkout.mobile.SimPayMobileApi
import pl.simpay.android.checkout.mobile.TransactionId
import pl.simpay.android.checkout.mobile.TransactionOrder

/**
 * Keeps the checkout alive across configuration changes and keeps its
 * [CheckoutRestorePoint] in saved state, so a restarted process can continue it.
 *
 * Saved state holds identifiers, one flag and the payment page link only. The session, the API key, the order
 * and the result callback are supplied again by the integrator after a restart.
 */
internal class MobileCheckoutViewModel(
    api: SimPayMobileApi,
    order: TransactionOrder?,
    userAgent: String,
    private val savedState: SavedStateHandle,
    polling: PollingConfig = PollingConfig()
) : ViewModel() {

    val controller = MobileCheckoutController(
        api = api,
        order = order,
        scope = viewModelScope,
        polling = polling,
        userAgent = userAgent
    )

    init {
        val restored = readRestorePoint()
        controller.onRestorePointChanged = ::writeRestorePoint

        when {
            restored != null -> controller.resumeAfterProcessDeath(restored)
            // No order and nothing saved: the process died before anything was recorded.
            order == null -> controller.resumeAfterProcessDeath(EMPTY)
        }
    }

    private fun readRestorePoint(): CheckoutRestorePoint? {
        if (!savedState.contains(KEY_CREATION_UNKNOWN)) {
            return null
        }
        return CheckoutRestorePoint(
            transactionId = TransactionId.parseOrNull(savedState[KEY_TRANSACTION_ID]),
            lastTransactionId = TransactionId.parseOrNull(savedState[KEY_LAST_TRANSACTION_ID]),
            creationOutcomeUnknown = savedState[KEY_CREATION_UNKNOWN] ?: false,
            paymentPageUrl = savedState[KEY_PAYMENT_PAGE_URL]
        )
    }

    private fun writeRestorePoint(point: CheckoutRestorePoint) {
        savedState[KEY_TRANSACTION_ID] = point.transactionId?.value
        savedState[KEY_LAST_TRANSACTION_ID] = point.lastTransactionId?.value
        savedState[KEY_CREATION_UNKNOWN] = point.creationOutcomeUnknown
        savedState[KEY_PAYMENT_PAGE_URL] = point.paymentPageUrl
    }

    companion object {
        private const val KEY_TRANSACTION_ID = "simpay_transaction_id"
        private const val KEY_LAST_TRANSACTION_ID = "simpay_last_transaction_id"
        private const val KEY_CREATION_UNKNOWN = "simpay_creation_unknown"
        private const val KEY_PAYMENT_PAGE_URL = "simpay_payment_page_url"

        private val EMPTY = CheckoutRestorePoint(
            transactionId = null,
            lastTransactionId = null,
            creationOutcomeUnknown = false
        )

        fun factory(
            api: SimPayMobileApi,
            order: TransactionOrder?,
            userAgent: String
        ): ViewModelProvider.Factory = viewModelFactory {
            initializer {
                MobileCheckoutViewModel(
                    api = api,
                    order = order,
                    userAgent = userAgent,
                    savedState = this.createSavedStateHandle()
                )
            }
        }
    }
}
