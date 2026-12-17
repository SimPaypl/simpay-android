package pl.simpay.android.checkout.mobile.internal.ui

import android.os.Bundle
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.widget.TextView
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.ViewModelProvider
import androidx.test.core.app.ApplicationProvider
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.android.controller.ActivityController
import org.robolectric.annotation.Config
import pl.simpay.android.R
import pl.simpay.android.checkout.mobile.BlikCode
import pl.simpay.android.checkout.mobile.ChannelAmountRange
import pl.simpay.android.checkout.mobile.CheckoutResult
import pl.simpay.android.checkout.mobile.CreateTransactionRequest
import pl.simpay.android.checkout.mobile.CreatedTransaction
import pl.simpay.android.checkout.mobile.MobileSdkSession
import pl.simpay.android.checkout.mobile.PaymentChannel
import pl.simpay.android.checkout.mobile.SimPayMobileApi
import pl.simpay.android.checkout.mobile.SimPayMobileCheckout
import pl.simpay.android.checkout.mobile.SimPayMobileConfiguration
import pl.simpay.android.checkout.mobile.TransactionId
import pl.simpay.android.checkout.mobile.TransactionOrder
import pl.simpay.android.checkout.mobile.TransactionSnapshot
import pl.simpay.android.checkout.mobile.TransactionStatus
import pl.simpay.android.checkout.mobile.internal.flow.MobileCheckoutRegistry
import pl.simpay.android.checkout.mobile.internal.flow.MobileCheckoutViewModel
import java.math.BigDecimal

/**
 * The sheet's lifecycle around process death, on a real fragment.
 *
 * Process death is simulated the way Android performs it: the activity saves its state,
 * everything in memory - the registry included - is dropped, and a new activity is
 * created from the saved bundle. The device scenario (`adb shell am kill` while the
 * browser is open) still has to be run by hand; this test guards the code path.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class CheckoutSheetLifecycleTest {

    /** Stands in for the integrator's activity; [onCreated] is its `onCreate` body. */
    class HostActivity : FragmentActivity() {
        override fun onCreate(savedInstanceState: Bundle?) {
            setTheme(com.google.android.material.R.style.Theme_MaterialComponents_Light)
            super.onCreate(savedInstanceState)
            onCreated?.invoke(this)
        }

        companion object {
            var onCreated: ((HostActivity) -> Unit)? = null
        }
    }

    private class FakeApi(private val status: String = "transaction_paid") : SimPayMobileApi {
        var createCalls = 0
        var blikCalls = 0
        val polledIds = mutableListOf<TransactionId>()

        override suspend fun createSession() = MobileSdkSession("mobsdk_test", null, null)

        override suspend fun getChannels(session: MobileSdkSession) = listOf(transferChannel)

        override suspend fun createTransaction(
            session: MobileSdkSession,
            request: CreateTransactionRequest
        ): CreatedTransaction {
            createCalls++
            return CreatedTransaction(TransactionId(TX_ID), "https://pay.example.com/$TX_ID")
        }

        override suspend fun submitBlikCode(
            session: MobileSdkSession,
            transactionId: TransactionId,
            code: BlikCode
        ) {
            blikCalls++
        }

        override suspend fun getTransactionStatus(
            session: MobileSdkSession,
            transactionId: TransactionId
        ): TransactionSnapshot {
            polledIds += transactionId
            return TransactionSnapshot(transactionId, TransactionStatus.fromRaw(status))
        }
    }

    private val configuration = SimPayMobileConfiguration("00000000", "Test shop")

    private val order = TransactionOrder(
        amount = BigDecimal("12.50"),
        currency = "PLN",
        control = "order-42",
        customerEmail = "payer@example.com",
        payerIpOverride = "203.0.113.10"
    )

    private val results = mutableListOf<CheckoutResult>()

    @After
    fun tearDown() {
        HostActivity.onCreated = null
        MobileCheckoutRegistry.clear()
    }

    private fun idle() = shadowOf(Looper.getMainLooper()).idle()

    private fun sheetOf(activity: FragmentActivity): SimPayCheckoutSheetFragment? =
        activity.supportFragmentManager.findFragmentByTag("simpay_checkout_sheet") as? SimPayCheckoutSheetFragment

    /** Opens the sheet and picks a redirect channel, so a transaction exists. */
    private fun startRedirectPayment(api: FakeApi): ActivityController<HostActivity> {
        val controller = Robolectric.buildActivity(HostActivity::class.java).setup()
        SimPayMobileCheckout.withApi(configuration, api)
            .present(controller.get(), order) { results += it }
        idle()

        val sheet = checkNotNull(sheetOf(controller.get()))
        // The ViewModel exists already, so the provider returns it without a factory.
        ViewModelProvider(sheet)[MobileCheckoutViewModel::class.java]
            .controller.selectChannel(transferChannel)
        idle()
        assertEquals(1, api.createCalls)
        return controller
    }

    /** Saves state, drops everything in memory and recreates the activity from it. */
    private fun killProcessAndReturn(
        controller: ActivityController<HostActivity>
    ): ActivityController<HostActivity> {
        val saved = Bundle()
        controller.pause().stop().saveInstanceState(saved)
        MobileCheckoutRegistry.clear()
        results.clear()
        controller.destroy()
        idle()
        results.clear()

        val restored = Robolectric.buildActivity(HostActivity::class.java).setup(saved)
        idle()
        return restored
    }

    @Test
    fun `restored sheet checks the same transaction and reports to the new receiver`() {
        val before = startRedirectPayment(FakeApi())

        val afterApi = FakeApi(status = "transaction_paid")
        val restoredResults = mutableListOf<CheckoutResult>()
        HostActivity.onCreated = { activity ->
            assertEquals("order-42", SimPayMobileCheckout.presentedCheckout(activity)?.control)
            SimPayMobileCheckout.withApi(configuration, afterApi)
                .restore(activity) { restoredResults += it }
        }

        val after = killProcessAndReturn(before)
        val sheet = checkNotNull(sheetOf(after.get())) { "the sheet must come back" }

        assertEquals("no second transaction after process death", 0, afterApi.createCalls)
        assertEquals(listOf(TransactionId(TX_ID)), afterApi.polledIds)
        assertTrue(textsOf(sheet.requireView()).contains(string(R.string.simpay_success_title)))

        sheet.dismiss()
        idle()

        val result = restoredResults.single() as CheckoutResult.Succeeded
        assertEquals(TX_ID, result.transactionId.value)
        assertTrue("the receiver of the dead process never hears back", results.isEmpty())
    }

    @Test
    fun `while checking a redirect payment the payer can go back or close as pending`() {
        val before = startRedirectPayment(FakeApi())

        val afterApi = FakeApi(status = "transaction_new")
        val restoredResults = mutableListOf<CheckoutResult>()
        HostActivity.onCreated = { activity ->
            SimPayMobileCheckout.withApi(configuration, afterApi)
                .restore(activity) { restoredResults += it }
        }

        val after = killProcessAndReturn(before)
        val sheet = checkNotNull(sheetOf(after.get()))
        val texts = textsOf(sheet.requireView())
        assertTrue(texts.contains(string(R.string.simpay_action_back_to_payment)))
        assertTrue(texts.contains(string(R.string.simpay_action_close)))

        sheet.dismiss()
        idle()

        val result = restoredResults.single() as CheckoutResult.Pending
        assertEquals(TX_ID, result.transactionId?.value)
        assertEquals(0, afterApi.createCalls)
    }

    @Test
    fun `empty registry without restore neither crashes nor closes silently`() {
        val before = startRedirectPayment(FakeApi())

        val after = killProcessAndReturn(before)
        val sheet = checkNotNull(sheetOf(after.get())) { "the sheet must stay visible" }

        val texts = textsOf(sheet.requireView())
        assertTrue(texts.contains(string(R.string.simpay_restore_missing_title)))

        // Closing it must not touch the missing ViewModel either.
        sheet.dismiss()
        idle()
        assertTrue(results.isEmpty())
    }

    @Test
    fun `restore called late still reconnects the sheet`() {
        val before = startRedirectPayment(FakeApi())
        val after = killProcessAndReturn(before)

        val afterApi = FakeApi(status = "transaction_paid")
        val restoredResults = mutableListOf<CheckoutResult>()
        assertTrue(
            SimPayMobileCheckout.withApi(configuration, afterApi)
                .restore(after.get()) { restoredResults += it }
        )
        idle()

        val sheet = checkNotNull(sheetOf(after.get()))
        assertTrue(textsOf(sheet.requireView()).contains(string(R.string.simpay_success_title)))
        assertEquals(0, afterApi.createCalls)

        sheet.dismiss()
        idle()
        assertTrue(restoredResults.single() is CheckoutResult.Succeeded)
    }

    @Test
    fun `rotation keeps the running checkout and delivers to the new receiver`() {
        val api = FakeApi(status = "transaction_new")
        val controller = startRedirectPayment(api)

        val rotatedResults = mutableListOf<CheckoutResult>()
        HostActivity.onCreated = { activity ->
            SimPayMobileCheckout.withApi(configuration, FakeApi())
                .restore(activity) { rotatedResults += it }
        }
        controller.recreate()
        idle()

        val sheet = checkNotNull(sheetOf(controller.get()))
        assertEquals("rotation never creates another transaction", 1, api.createCalls)

        sheet.dismiss()
        idle()

        val result = rotatedResults.single() as CheckoutResult.Pending
        assertEquals(TX_ID, result.transactionId?.value)
        assertTrue(results.isEmpty())
    }

    @Test
    fun `restore without a sheet does nothing`() {
        val controller = Robolectric.buildActivity(HostActivity::class.java).setup()
        val restored = SimPayMobileCheckout.withApi(configuration, FakeApi())
            .restore(controller.get()) { results += it }

        assertEquals(false, restored)
        assertEquals(null, SimPayMobileCheckout.presentedCheckout(controller.get()))
    }

    private fun string(id: Int): String =
        ApplicationProvider.getApplicationContext<android.content.Context>().getString(id)

    private fun textsOf(view: View): List<String> = when (view) {
        is TextView -> listOf(view.text.toString())
        is ViewGroup -> (0 until view.childCount).flatMap { textsOf(view.getChildAt(it)) }
        else -> emptyList()
    }

    private companion object {
        const val TX_ID = "11111111-2222-3333-4444-555555555555"

        val transferChannel = PaymentChannel(
            id = "mbank",
            name = "mBank",
            type = "transfer",
            img = null,
            currencies = listOf("PLN"),
            amount = ChannelAmountRange(min = "1.00", max = "5000.00")
        )
    }
}
