package pl.simpay.android.checkout.mobile

import androidx.lifecycle.SavedStateHandle
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import pl.simpay.android.checkout.mobile.internal.flow.MobileCheckoutState
import pl.simpay.android.checkout.mobile.internal.flow.MobileCheckoutViewModel
import pl.simpay.android.checkout.mobile.internal.flow.PollingConfig
import java.math.BigDecimal

/**
 * Process death: only saved state survives, the API and the order are gone.
 *
 * Each test drives a checkout, copies its saved state into a fresh ViewModel built
 * without an order and with a new API - exactly what a restarted process has - and
 * checks that a known transaction is re-checked, never created again, and that an
 * unknown outcome is reported as unknown instead of being retried or called a success.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class ProcessDeathRestoreTest {

    private val dispatcher = StandardTestDispatcher()

    @Before
    fun setUp() {
        Dispatchers.setMain(dispatcher)
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
    }

    private val blikChannel = PaymentChannel(
        id = "blik",
        name = "BLIK",
        type = "blik",
        img = null,
        currencies = listOf("PLN"),
        amount = ChannelAmountRange(min = "1.00", max = "500.00")
    )

    private val transferChannel = PaymentChannel(
        id = "mbank",
        name = "mBank",
        type = "transfer",
        img = null,
        currencies = listOf("PLN"),
        amount = ChannelAmountRange(min = "1.00", max = "5000.00")
    )

    private val order = TransactionOrder(
        amount = BigDecimal("1.00"),
        currency = "PLN",
        control = "order-123",
        customerEmail = "payer@example.com",
        payerIpOverride = "203.0.113.10"
    )

    private class FakeApi(
        var createError: Throwable? = null,
        var blikError: Throwable? = null,
        /** When set, `createTransaction` never returns: the process dies mid-request. */
        var hangOnCreate: Boolean = false,
        var status: String = "transaction_new"
    ) : SimPayMobileApi {

        var sessionCalls = 0
        var channelCalls = 0
        var createCalls = 0
        var blikCalls = 0
        val polledIds = mutableListOf<TransactionId>()

        val totalCalls get() = sessionCalls + channelCalls + createCalls + blikCalls + polledIds.size

        override suspend fun createSession(): MobileSdkSession {
            sessionCalls++
            return MobileSdkSession("mobsdk_test_$sessionCalls", null, null)
        }

        override suspend fun getChannels(session: MobileSdkSession): List<PaymentChannel> {
            channelCalls++
            return emptyList()
        }

        override suspend fun createTransaction(
            session: MobileSdkSession,
            request: CreateTransactionRequest
        ): CreatedTransaction {
            createCalls++
            if (hangOnCreate) {
                CompletableDeferred<Unit>().await()
            }
            createError?.let { throw it }
            return CreatedTransaction(TransactionId(TX_ID), "https://pay.example.com/$TX_ID")
        }

        override suspend fun submitBlikCode(
            session: MobileSdkSession,
            transactionId: TransactionId,
            code: BlikCode
        ) {
            blikCalls++
            blikError?.let { throw it }
        }

        override suspend fun getTransactionStatus(
            session: MobileSdkSession,
            transactionId: TransactionId
        ): TransactionSnapshot {
            polledIds += transactionId
            return TransactionSnapshot(transactionId, TransactionStatus.fromRaw(status))
        }
    }

    /** Before death: a zero budget ends polling after one check, so nothing loops. */
    private fun liveCheckout(api: FakeApi, savedState: SavedStateHandle) = MobileCheckoutViewModel(
        api = api,
        order = order,
        userAgent = "test",
        savedState = savedState,
        polling = PollingConfig(budgetMs = 0)
    )

    /** After death: no order, a new API, and only what saved state carried over. */
    private fun restartedCheckout(api: FakeApi, before: SavedStateHandle) = MobileCheckoutViewModel(
        api = api,
        order = null,
        userAgent = "test",
        savedState = SavedStateHandle(before.keys().associateWith { key -> before.get<Any?>(key) })
    )

    @Test
    fun `redirect transaction is re-checked with a fresh session after process death`() = runTest {
        val saved = SavedStateHandle()
        val live = liveCheckout(FakeApi(), saved)
        live.controller.selectChannel(transferChannel)
        runCurrent()
        assertTrue(live.controller.state.value is MobileCheckoutState.Redirecting)

        val api = FakeApi(status = "transaction_paid")
        val restarted = restartedCheckout(api, saved)
        advanceUntilIdle()

        assertEquals(0, api.createCalls)
        assertEquals(listOf(TransactionId(TX_ID)), api.polledIds)
        assertTrue("a new session must be fetched", api.sessionCalls >= 1)
        val result = restarted.controller.currentResult() as CheckoutResult.Succeeded
        assertEquals(TX_ID, result.transactionId.value)
    }

    @Test
    fun `restored redirect payment can be reopened, restored blik cannot`() = runTest {
        val redirectSaved = SavedStateHandle()
        liveCheckout(FakeApi(), redirectSaved).controller.selectChannel(transferChannel)
        runCurrent()
        val redirect = restartedCheckout(FakeApi(), redirectSaved)
        val checking = redirect.controller.state.value as MobileCheckoutState.CheckingStatus
        assertEquals("https://pay.example.com/$TX_ID", checking.paymentPageUrl)

        val blikSaved = SavedStateHandle()
        val blikLive = liveCheckout(FakeApi(), blikSaved)
        blikLive.controller.selectChannel(blikChannel)
        blikLive.controller.submitBlikCode("123456")
        runCurrent()
        val blik = restartedCheckout(FakeApi(), blikSaved)
        val blikChecking = blik.controller.state.value as MobileCheckoutState.CheckingStatus
        assertNull("BLIK has no page to return to", blikChecking.paymentPageUrl)
    }

    @Test
    fun `closing while the status is still checked reports pending`() = runTest {
        val saved = SavedStateHandle()
        liveCheckout(FakeApi(), saved).controller.selectChannel(transferChannel)
        runCurrent()

        val restarted = restartedCheckout(FakeApi(status = "transaction_new"), saved)
        assertTrue(restarted.controller.state.value is MobileCheckoutState.CheckingStatus)

        val result = restarted.controller.currentResult() as CheckoutResult.Pending
        assertEquals(TX_ID, result.transactionId?.value)
    }

    @Test
    fun `blik code is never sent again after process death`() = runTest {
        val saved = SavedStateHandle()
        val live = liveCheckout(FakeApi(), saved)
        live.controller.selectChannel(blikChannel)
        live.controller.submitBlikCode("123456")
        runCurrent()

        val api = FakeApi(status = "transaction_paid")
        val restarted = restartedCheckout(api, saved)
        advanceUntilIdle()

        assertEquals(0, api.createCalls)
        assertEquals(0, api.blikCalls)
        assertEquals(listOf(TransactionId(TX_ID)), api.polledIds)
        assertTrue(restarted.controller.currentResult() is CheckoutResult.Succeeded)
    }

    @Test
    fun `restored transaction still open is reported as pending, never as success`() = runTest {
        val saved = SavedStateHandle()
        val live = liveCheckout(FakeApi(), saved)
        live.controller.selectChannel(transferChannel)
        runCurrent()

        val api = FakeApi(status = "transaction_new")
        val restarted = MobileCheckoutViewModel(
            api = api,
            order = null,
            userAgent = "test",
            savedState = SavedStateHandle(saved.keys().associateWith { saved.get<Any?>(it) }),
            polling = PollingConfig(budgetMs = 0)
        )
        advanceUntilIdle()

        val result = restarted.controller.currentResult() as CheckoutResult.Pending
        assertEquals(TX_ID, result.transactionId?.value)
        assertEquals(0, api.createCalls)
    }

    @Test
    fun `death while creating the transaction is reported as unknown and not retried`() = runTest {
        val saved = SavedStateHandle()
        val live = liveCheckout(FakeApi(hangOnCreate = true), saved)
        live.controller.selectChannel(transferChannel)
        runCurrent()
        assertTrue(live.controller.state.value is MobileCheckoutState.CreatingTransaction)

        val api = FakeApi()
        val restarted = restartedCheckout(api, saved)
        advanceUntilIdle()

        assertEquals("nothing may be sent after an unknown creation", 0, api.totalCalls)
        val state = restarted.controller.state.value as MobileCheckoutState.Failed
        assertEquals(MobileCheckoutError.Indeterminate, state.error)
        assertFalse(state.retryable)

        val result = restarted.controller.currentResult() as CheckoutResult.Failed
        assertEquals(MobileCheckoutError.Indeterminate, result.error)
        assertNull(result.transactionId)
    }

    @Test
    fun `indeterminate creation failure stays unknown after process death`() = runTest {
        val saved = SavedStateHandle()
        val live = liveCheckout(
            FakeApi(createError = SimPayApiException(MobileCheckoutError.Indeterminate)),
            saved
        )
        live.controller.selectChannel(transferChannel)
        advanceUntilIdle()

        val api = FakeApi()
        val restarted = restartedCheckout(api, saved)
        advanceUntilIdle()

        assertEquals(0, api.totalCalls)
        val result = restarted.controller.currentResult() as CheckoutResult.Failed
        assertEquals(MobileCheckoutError.Indeterminate, result.error)
    }

    @Test
    fun `explicitly rejected creation leaves nothing to resume`() = runTest {
        val saved = SavedStateHandle()
        val live = liveCheckout(
            FakeApi(createError = SimPayApiException(MobileCheckoutError.ValidationFailed, httpCode = 422)),
            saved
        )
        live.controller.selectChannel(transferChannel)
        advanceUntilIdle()

        val api = FakeApi()
        val restarted = restartedCheckout(api, saved)
        advanceUntilIdle()

        assertEquals(0, api.totalCalls)
        assertEquals(MobileCheckoutState.NothingToResume, restarted.controller.state.value)
        assertEquals(CheckoutResult.Cancelled, restarted.controller.currentResult())
    }

    @Test
    fun `death before any transaction ends as cancelled without calling the api`() = runTest {
        val saved = SavedStateHandle()
        val live = liveCheckout(FakeApi(), saved)
        live.controller.loadChannels(force = true)
        advanceUntilIdle()

        val api = FakeApi()
        val restarted = restartedCheckout(api, saved)
        advanceUntilIdle()

        assertEquals(0, api.totalCalls)
        assertEquals(MobileCheckoutState.NothingToResume, restarted.controller.state.value)
        assertEquals(CheckoutResult.Cancelled, restarted.controller.currentResult())
    }

    @Test
    fun `restarted sheet without any saved state does not load channels`() = runTest {
        val api = FakeApi()
        val restarted = restartedCheckout(api, SavedStateHandle())
        restarted.controller.loadChannelsIfNeeded()
        advanceUntilIdle()

        assertEquals(0, api.totalCalls)
        assertEquals(CheckoutResult.Cancelled, restarted.controller.currentResult())
    }

    @Test
    fun `abandoned blik transaction is still reported after process death`() = runTest {
        val saved = SavedStateHandle()
        val live = liveCheckout(
            FakeApi(blikError = SimPayApiException(MobileCheckoutError.BlikRejected, httpCode = 422)),
            saved
        )
        live.controller.selectChannel(blikChannel)
        live.controller.submitBlikCode("123456")
        advanceUntilIdle()
        assertNull(live.controller.transactionId)

        val api = FakeApi()
        val restarted = restartedCheckout(api, saved)
        advanceUntilIdle()

        assertEquals(0, api.totalCalls)
        // Never "cancelled" for a transaction the API already knows about.
        val result = restarted.controller.currentResult() as CheckoutResult.Pending
        assertEquals(TX_ID, result.transactionId?.value)
    }

    private companion object {
        const val TX_ID = "11111111-2222-3333-4444-555555555555"
    }
}
