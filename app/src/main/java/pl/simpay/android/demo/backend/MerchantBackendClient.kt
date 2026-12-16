package pl.simpay.android.demo.backend

import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONException
import org.json.JSONObject
import pl.simpay.android.checkout.mobile.MobileCheckoutError
import pl.simpay.android.checkout.mobile.MobileSdkSession
import pl.simpay.android.checkout.mobile.SimPayApiException
import java.io.IOException
import java.math.BigDecimal
import java.net.HttpURLConnection
import java.net.URL

/** An order as the merchant backend stores it. The app never sets these values. */
data class BackendOrder(
    val orderId: String,
    /** Public service id for the SDK URLs. The keys stay on the backend. */
    val serviceId: String,
    val status: String,
    val description: String,
    val amount: BigDecimal,
    val currency: String,
    val customerEmail: String
) {
    /** Decided by the backend from the verified SimPay notification, never by the app. */
    val isPaid: Boolean get() = status == "paid"
}

/**
 * Client of the example merchant backend in `examples/merchant-backend`.
 *
 * Copy and adapt it: the paths and fields are those of the example, the shape of the
 * exchange is what matters. The app holds the user's credential, never the merchant
 * API key: the backend turns the key into a short lived session for one order.
 *
 * Nothing here is logged: neither the user credential nor the issued token.
 */
class MerchantBackendClient(
    baseUrl: String,
    /** Stands in for your app's user login (session cookie, OAuth token...). */
    private val userToken: String,
    private val transport: Transport = UrlConnectionTransport(),
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO
) {
    private val baseUrl = baseUrl.trimEnd('/')

    /** The price comes from the backend catalog; the app only names the product. */
    suspend fun createOrder(productId: String): BackendOrder {
        val body = JSONObject().put("productId", productId).toString()
        return parseOrder(call("POST", "/orders", body))
    }

    suspend fun getOrder(orderId: String): BackendOrder =
        parseOrder(call("GET", "/orders/${orderId.urlSegment()}", null))

    /** A fresh session for paying [orderId]; the backend refuses a paid or foreign order. */
    suspend fun createMobileSession(orderId: String): MobileSdkSession {
        val json = call("POST", "/orders/${orderId.urlSegment()}/mobile-session", "{}")
        return MobileSdkSession(
            token = json.requireString("token"),
            expiresAt = json.optString("expiresAt").takeIf { it.isNotBlank() },
            // Observed by the backend on this very request: a device cannot know its
            // own public address.
            payerIp = json.requireString("payerIp")
        )
    }

    private suspend fun call(method: String, path: String, body: String?): JSONObject =
        withContext(ioDispatcher) {
            val response = try {
                transport.execute(
                    method = method,
                    url = baseUrl + path,
                    headers = mapOf(
                        "Accept" to "application/json",
                        "Content-Type" to "application/json",
                        "Authorization" to "Bearer $userToken"
                    ),
                    body = body
                )
            } catch (exception: IOException) {
                throw SimPayApiException(
                    error = MobileCheckoutError.NoInternet,
                    message = "Merchant backend unreachable",
                    cause = exception
                )
            }

            if (response.code !in 200..299) {
                throw SimPayApiException(
                    error = errorFor(response.code),
                    httpCode = response.code,
                    // The backend's error code only; it carries no secrets.
                    message = "Merchant backend: HTTP ${response.code} ${errorCode(response.body)}".trim()
                )
            }

            try {
                JSONObject(response.body)
            } catch (exception: JSONException) {
                throw SimPayApiException(
                    error = MobileCheckoutError.InvalidResponse,
                    message = "Merchant backend sent malformed JSON",
                    cause = exception
                )
            }
        }

    private fun parseOrder(json: JSONObject): BackendOrder {
        val amount = json.requireString("amount").toBigDecimalOrNull()
            ?: throw invalid("amount")
        return BackendOrder(
            orderId = json.requireString("orderId"),
            serviceId = json.requireString("serviceId"),
            status = json.requireString("status"),
            description = json.requireString("description"),
            amount = amount,
            currency = json.requireString("currency"),
            customerEmail = json.requireString("customerEmail")
        )
    }

    private fun errorFor(code: Int): MobileCheckoutError = when (code) {
        401, 403 -> MobileCheckoutError.Unauthorized
        429 -> MobileCheckoutError.RateLimited
        else -> MobileCheckoutError.SessionFailed
    }

    private fun errorCode(body: String): String =
        runCatching { JSONObject(body).optString("error") }.getOrNull().orEmpty()

    private fun JSONObject.requireString(key: String): String =
        optString(key).takeIf { has(key) && !isNull(key) && it.isNotBlank() } ?: throw invalid(key)

    private fun invalid(field: String) = SimPayApiException(
        error = MobileCheckoutError.InvalidResponse,
        message = "Merchant backend response is missing $field"
    )

    private fun String.urlSegment(): String = java.net.URLEncoder.encode(this, "UTF-8")

    data class Response(val code: Int, val body: String)

    /** Seam for tests; the default uses [HttpURLConnection]. */
    fun interface Transport {
        @Throws(IOException::class)
        fun execute(method: String, url: String, headers: Map<String, String>, body: String?): Response
    }

    class UrlConnectionTransport : Transport {
        override fun execute(
            method: String,
            url: String,
            headers: Map<String, String>,
            body: String?
        ): Response {
            val connection = (URL(url).openConnection() as HttpURLConnection).apply {
                requestMethod = method
                connectTimeout = 15_000
                readTimeout = 20_000
                useCaches = false
                headers.forEach(::setRequestProperty)
                doOutput = body != null
            }
            try {
                body?.let { text -> connection.outputStream.use { it.write(text.toByteArray()) } }
                val code = connection.responseCode
                val stream = if (code in 200..299) connection.inputStream else connection.errorStream
                return Response(code, stream?.bufferedReader()?.use { it.readText() }.orEmpty())
            } finally {
                connection.disconnect()
            }
        }
    }
}
