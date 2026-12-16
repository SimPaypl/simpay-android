package pl.simpay.android.demo.backend

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import pl.simpay.android.checkout.mobile.MobileCheckoutError
import pl.simpay.android.checkout.mobile.SimPayApiException
import java.io.IOException
import java.math.BigDecimal

@OptIn(ExperimentalCoroutinesApi::class)
class MerchantBackendClientTest {

    private data class Call(val method: String, val url: String, val headers: Map<String, String>, val body: String?)

    private val calls = mutableListOf<Call>()

    private fun client(code: Int, body: String) = MerchantBackendClient(
        baseUrl = "http://10.0.2.2:8080/",
        userToken = "user-token",
        transport = { method, url, headers, requestBody ->
            calls += Call(method, url, headers, requestBody)
            MerchantBackendClient.Response(code, body)
        },
        ioDispatcher = UnconfinedTestDispatcher()
    )

    private val orderJson = """
        {"orderId":"ord_1","serviceId":"stub0001","status":"awaiting_payment",
         "description":"Słuchawki bezprzewodowe","amount":"49.99","currency":"PLN",
         "customerEmail":"demo@example.com"}
    """.trimIndent()

    @Test
    fun `createOrder sends only the product and reads the price from the backend`() = runTest {
        val order = client(201, orderJson).createOrder("headphones")

        assertEquals(BigDecimal("49.99"), order.amount)
        assertEquals("stub0001", order.serviceId)
        assertFalse(order.isPaid)
        val call = calls.single()
        assertEquals("POST", call.method)
        assertEquals("http://10.0.2.2:8080/orders", call.url)
        assertEquals("""{"productId":"headphones"}""", call.body)
        assertEquals("Bearer user-token", call.headers["Authorization"])
    }

    @Test
    fun `createMobileSession maps token, expiry and the payer IP seen by the backend`() = runTest {
        val session = client(
            200,
            """{"token":"mobsdk_abc","expiresAt":"2026-12-16T12:15:00+01:00","payerIp":"93.184.216.34"}"""
        ).createMobileSession("ord_1")

        assertEquals("mobsdk_abc", session.token)
        assertEquals("2026-12-16T12:15:00+01:00", session.expiresAt)
        assertEquals("93.184.216.34", session.payerIp)
        assertEquals("http://10.0.2.2:8080/orders/ord_1/mobile-session", calls.single().url)
    }

    @Test
    fun `getOrder reports paid only when the backend says so`() = runTest {
        val order = client(200, orderJson.replace("awaiting_payment", "paid")).getOrder("ord_1")
        assertTrue(order.isPaid)
    }

    @Test
    fun `HTTP errors map to SDK errors`() = runTest {
        val expected = mapOf(
            401 to MobileCheckoutError.Unauthorized,
            403 to MobileCheckoutError.Unauthorized,
            404 to MobileCheckoutError.SessionFailed,
            409 to MobileCheckoutError.SessionFailed,
            429 to MobileCheckoutError.RateLimited,
            502 to MobileCheckoutError.SessionFailed
        )
        expected.forEach { (code, error) ->
            val exception = failure { client(code, """{"error":"x"}""").createMobileSession("ord_1") }
            assertEquals("HTTP $code", error, exception.error)
            assertEquals(code, exception.httpCode)
        }
    }

    @Test
    fun `a session without payer IP is rejected instead of guessed`() = runTest {
        val exception = failure {
            client(200, """{"token":"mobsdk_abc","expiresAt":"x"}""").createMobileSession("ord_1")
        }
        assertEquals(MobileCheckoutError.InvalidResponse, exception.error)
    }

    @Test
    fun `malformed JSON is an invalid response`() = runTest {
        assertEquals(MobileCheckoutError.InvalidResponse, failure { client(200, "<html>").getOrder("ord_1") }.error)
    }

    @Test
    fun `an unreachable backend is reported as no internet`() = runTest {
        val unreachable = MerchantBackendClient(
            baseUrl = "http://10.0.2.2:8080",
            userToken = "user-token",
            transport = { _, _, _, _ -> throw IOException("refused") },
            ioDispatcher = UnconfinedTestDispatcher()
        )
        assertEquals(MobileCheckoutError.NoInternet, failure { unreachable.createOrder("headphones") }.error)
    }

    @Test
    fun `errors never carry the user token`() = runTest {
        val exception = failure { client(401, """{"error":"unauthorized"}""").createOrder("headphones") }
        assertFalse(exception.message.orEmpty().contains("user-token"))
    }

    private suspend fun failure(block: suspend () -> Unit): SimPayApiException {
        try {
            block()
        } catch (exception: SimPayApiException) {
            return exception
        }
        fail("expected SimPayApiException")
        throw AssertionError()
    }
}
