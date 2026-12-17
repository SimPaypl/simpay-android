# Adding the payment sheet to another app

How to run this SDK inside a different Android application, either to evaluate it or to
integrate it for real.

For the behaviour of the SDK itself — result mapping, direct channel fields, BLIK rules
and the rules that protect money — see [README.md](README.md).

---

## 1. Prerequisite that no code can replace

The service must be prepared in the **SimPay merchant panel**:

1. **Mobile SDK support enabled.** Without it the session endpoint issues no token and
   the sheet fails before loading a single channel.
2. **The deep link scheme registered**, character for character identical to the one in
   your `AndroidManifest.xml` and in `TransactionReturns`.

A mismatch in point 2 has no compile error and no runtime error: the payment succeeds,
the payer simply never comes back to the app.

---

## 2. Wiring the dependency

The SDK needs `compileSdk 34` and `minSdk 21` — both the lowest its dependencies permit,
so it constrains your project as little as possible (see the badges in
[README.md](README.md)). Do **not** apply `org.jetbrains.kotlin.android`: AGP 9 already
brings Kotlin, and applying both fails with *"extension with name 'kotlin' already
registered"*.

### Option A - composite build (best while testing)

Changes in the SDK are picked up on the next build, with no publishing step.

`settings.gradle.kts` of the other app:

```kotlin
includeBuild("../SimPayAndroidSDK") {
    dependencySubstitution {
        substitute(module("pl.simpay:checkout-android"))
            .using(project(":sdk"))
    }
}
```

`build.gradle.kts` of the app module - note there is no version, the substitution
supplies it:

```kotlin
dependencies {
    implementation("pl.simpay:checkout-android")
}
```

### Option B - local Maven (closest to real consumption)

In this project:

```zsh
./gradlew :sdk:publishToMavenLocal
```

In the other app, `settings.gradle.kts`:

```kotlin
dependencyResolutionManagement {
    repositories {
        mavenLocal()   // must come first
        google()
        mavenCentral()
    }
}
```

`build.gradle.kts`:

```kotlin
dependencies {
    implementation("pl.simpay:checkout-android:1.0.2")
}
```

Republish after every SDK change, otherwise the app keeps the previous artifact.

### What arrives with it

`androidx.fragment:fragment-ktx` reaches your compile classpath, because
`present(activity: FragmentActivity)` exposes that type. AppCompat, Browser (Custom
Tabs), Lifecycle, Material and coroutines arrive at runtime.

---

## 3. The activity has to be a `FragmentActivity`

The sheet keeps its state in a `ViewModel` and the transaction id in saved state. That is
what lets it survive a rotation, and - together with `restore`, see
[section 6](#6-rotation-and-process-death) - a process death. `ComponentActivity` alone
is not enough; `AppCompatActivity` already qualifies.

```kotlin
class CheckoutActivity : FragmentActivity() { /* ... */ }
```

---

## 4. Supplying the session

The session endpoint needs the **merchant API key**, which must never ship inside an
app: anyone can read it out of the APK and use it to create transactions and order
refunds. The SDK therefore provides no implementation that takes an API key - your
backend exchanges the key for a short lived token (~15 minutes).

This repository has a complete, runnable pair to copy from:

| Side | Where | What it does |
| --- | --- | --- |
| server | [`examples/merchant-backend`](examples/merchant-backend) | creates the order, issues the session, verifies the IPN |
| app | `app/src/main/java/pl/simpay/android/demo/backend/` | `MerchantBackendClient` and `BackendSessionProvider` |

The provider asks your backend for a session **for one order**; the backend checks that
the order belongs to the logged in user and is still unpaid before calling SimPay:

```kotlin
class BackendSessionProvider(
    private val client: MerchantBackendClient,
    private val orderId: String
) : MobileSessionProvider {

    // Called again when the token expires mid-checkout: every call is a fresh token.
    override suspend fun provideSession(): MobileSdkSession = client.createMobileSession(orderId)
}
```

```kotlin
// MerchantBackendClient.createMobileSession, simplified:
MobileSdkSession(
    token = json.getString("token"),          // full value, including the "mobsdk_" prefix
    expiresAt = json.optString("expiresAt"),  // from the SimPay response
    payerIp = json.getString("payerIp")       // the address the backend saw on this request
)
```

`payerIp` must be the **public** address seen by the backend: the SimPay response does
not contain it, a device cannot determine its own public IP, and a local interface
address is rejected by the API. Behind a reverse proxy, the backend may read
`X-Forwarded-For` only from proxies it trusts - see the backend README.

### Trying it without a SimPay account

- Run the example backend with its **local SimPay stub** (`npm start` in
  `examples/merchant-backend`) and point the demo at it - see
  [README, section 5](README.md#5-demo-app). The whole flow, IPN included, runs on your
  machine without credentials or money.
- Copy `app/src/debug/java/pl/simpay/android/demo/debug/DebugApiKeySessionProvider.kt`
  into your own `src/debug` source set to call the real API without a backend. It
  lives there on purpose, so it cannot reach a release build - and keep the key out of
  `defaultConfig`, or it lands in the release APK anyway.
- Or skip the network entirely with `SimPayMobileCheckout.withApi(configuration, fake)`,
  passing your own `SimPayMobileApi`. See `FakeMobileSdkApi` in the demo.

A successful fake or stub run proves your code works, not that the service is set up.

---

## 5. Presenting the sheet

The order comes from your backend, so the amount and the order id are the server's:

```kotlin
private fun pay() = lifecycleScope.launch {
    val order = backend.createOrder(productId = "headphones")   // price set by the server

    val checkout = SimPayMobileCheckout(
        configuration = SimPayMobileConfiguration(
            serviceId = order.serviceId,         // from the merchant panel, via the backend
            merchantDisplayName = "My Shop"      // shown on the sheet
        ),
        sessionProvider = BackendSessionProvider(backend, order.orderId)
    )

    val payment = TransactionOrder(
        amount = order.amount,                   // at least 1
        currency = order.currency,
        description = order.description,        // max 64 characters
        control = order.orderId,                 // your order id, max 128; the IPN carries it back
        customerEmail = order.customerEmail,     // required by direct channels
        customerCountryCode = "PL",              // derived from the currency when omitted
        returns = TransactionReturns(
            success = "myapp://payment-return?result=success",
            failure = "myapp://payment-return?result=failure"
        )
    )

    checkout.present(this@CheckoutActivity, payment) { result ->
        when (result) {
            is CheckoutResult.Succeeded -> showWaitingForConfirmation()
            is CheckoutResult.Pending   -> showPendingNotice()
            is CheckoutResult.Failed    -> showRetry()
            CheckoutResult.Cancelled    -> Unit
        }
        // Then ask the backend (GET /orders/{id}) - only its answer means "paid".
    }
}
```

> **No value above is proof of payment.** The amount is whatever the app claims, and the
> API does not bind it to the session token. Release goods only after your backend has
> verified the SimPay webhook - status, amount, currency, `control`, service id - against
> its own order record.

---

## 6. Rotation and process death

While the payer is in the bank or the browser, Android may kill your app's process.
When they come back, Android recreates the activity and the sheet - but the API, the
session provider and your result callback lived only in memory and are gone. The SDK
never stores them, nor the API key, tokens or the BLIK code.

So call `restore` in `onCreate` of the activity that calls `present`, **every time**,
after `super.onCreate`:

```kotlin
override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)

    // Null when no sheet is shown; `control` is the order id you passed to present().
    SimPayMobileCheckout.presentedCheckout(this)?.let { presented ->
        val orderId = presented.control ?: return@let
        val checkout = SimPayMobileCheckout(
            configuration = SimPayMobileConfiguration(serviceId, "My Shop"),
            sessionProvider = BackendSessionProvider(backend, orderId)
        )
        checkout.restore(this) { result -> handleResult(result) }
    }
}
```

`serviceId` is public; keep it yourself (for example in `onSaveInstanceState`) so the
checkout can be rebuilt without waiting for the network.

What the payer and your callback get after a restart:

| Where the process died | What the SDK does | Result |
| --- | --- | --- |
| after the transaction was created (bank, browser, BLIK confirmation) | fetches a fresh session and checks **the same** transaction; no new transaction, no BLIK code sent again | `Succeeded`, `Failed` or `Pending`, as usual |
| while the transaction was being created | nothing: the transaction may or may not exist | `Failed(error = Indeterminate, transactionId = null)` - check the order on your backend before offering another payment |
| before anything was created | closes the sheet | `Cancelled` |
| `restore` was not called | tells the payer the payment could not be resumed and logs a warning (tag `SimPayCheckout`) | none - the result cannot be delivered |

While the status of a redirect payment is being checked, the payer can tap **Return to
payment** - the same transaction's page, never a new payment - or **Close**, which reports
`Pending`. To make that work after a restart, saved state also keeps the payment page
link. BLIK gets neither button.

After a rotation the sheet keeps running and `restore` only swaps in the new callback.
`restore` may also be called later than `onCreate`; until then the sheet waits.

Your backend and the IPN still decide whether the order is paid. Test it on a device:
start a redirect payment, run `adb shell am kill <your.package>` while the browser is in
front, and go back to the app.

---

## 7. Coming back from the browser

Redirect channels open a Custom Tab. Without the activity below the payer stays in the
browser after paying.

`AndroidManifest.xml`:

```xml
<activity
    android:name=".PaymentReturnActivity"
    android:exported="true"
    android:theme="@android:style/Theme.Translucent.NoTitleBar">
    <intent-filter>
        <action android:name="android.intent.action.VIEW" />
        <category android:name="android.intent.category.DEFAULT" />
        <category android:name="android.intent.category.BROWSABLE" />
        <!-- Must match TransactionReturns and the merchant panel exactly. -->
        <data android:scheme="myapp" android:host="payment-return" />
    </intent-filter>
</activity>
```

```kotlin
class PaymentReturnActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Bring the checkout activity back; the sheet re-checks the status itself.
        startActivity(
            Intent(this, CheckoutActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        )
        finish()
    }
}
```

The checkout activity needs `android:launchMode="singleTop"`. Returning proves nothing
by itself - the SDK always re-reads the transaction status.

---

## 8. Checklist

| # | Step | How you know it worked |
|---|---|---|
| 1 | Mobile SDK enabled in the panel | session endpoint returns a token, not HTTP 500 |
| 2 | Deep link scheme in all three places | the browser hands control back to the app |
| 3 | Dependency resolves | `SimPayMobileCheckout` imports |
| 4 | Activity is a `FragmentActivity` | `present(this, ...)` compiles |
| 5 | Session provider returns a token | the sheet lists payment channels |
| 6 | `payerIp` present | BLIK does not fail with `MissingPayerIp` |
| 7 | Backend verifies the webhook | only then are goods released |
| 8 | `restore` called in `onCreate` | after `adb shell am kill` in the browser, the sheet comes back and reports a result |

---

## 9. When something fails

The sheet shows the payer a localised message, while the technical reason travels in
`CheckoutResult.Failed.error` and `.message`. Log those two in debug builds; without
them every configuration mistake looks the same as a declined payment.

To tell a wrong service id from a service that simply has no mobile SDK enabled, call
the endpoints directly - no token needed, the status code alone is the answer:

```zsh
curl -s -o /dev/null -w '%{http_code}\n' -X POST \
    https://api.simpay.pl/payment/<service-id>/transactions \
    -H 'Content-Type: application/json' -d '{}'
```

`ROUTE_NOT_FOUND` or `404` means the service id is wrong. A `401`, `403` or `422` means
the id is fine and only the authentication is missing. A `500` on
`/mobile-sdk/session`, while the same key works on `/channels`, points at the service
configuration on the SimPay side rather than at anything in your app.

| Symptom | Cause |
|---|---|
| sheet fails immediately, `SessionFailed` | mobile SDK not enabled for the service, or the API key does not match the `serviceId` |
| `MissingPayerIp` | the session provider returned no `payerIp` and the order carries no `payerIpOverride` |
| `MissingCountryCode` | currency maps to no single country; pass `customerCountryCode` |
| payer stays in the browser | the deep link scheme differs between the panel, the manifest and `TransactionReturns` |
| `RateLimited` | the session endpoint allows roughly 5 requests per minute |
| build fails on AAR metadata | the app compiles against an SDK older than 34 |
| *"extension with name 'kotlin' already registered"* | `org.jetbrains.kotlin.android` applied next to AGP 9; remove it |



