package pl.simpay.android.demo

import android.os.Bundle
import androidx.activity.compose.setContent
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.fragment.app.FragmentActivity
import pl.simpay.android.checkout.mobile.CheckoutResult
import pl.simpay.android.checkout.mobile.MobileCheckoutError
import pl.simpay.android.demo.ui.theme.SimPayAndroidSDKTheme

/**
 * Demo shop with a single item.
 *
 * The whole integration is the [DemoCheckout.present] call below: open the sheet and
 * read the result. Nothing is configured on screen.
 */
class MainActivity : FragmentActivity() {

    /** Outcome text, kept here so a sheet reconnected in onCreate can write to it. */
    private val message = mutableStateOf<String?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        message.value = savedInstanceState?.getString(KEY_MESSAGE)

        // A sheet recreated after rotation or process death needs a new result receiver.
        DemoCheckout.restore(
            activity = this,
            savedInstanceState = savedInstanceState,
            onResult = ::showResult,
            onServerConfirmation = ::showServerConfirmation
        )

        setContent {
            SimPayAndroidSDKTheme {
                Scaffold(modifier = Modifier.fillMaxSize()) { padding ->
                    CartScreen(
                        message = message.value,
                        onPay = {
                            message.value = null
                            DemoCheckout.present(
                                activity = this,
                                onResult = ::showResult,
                                onServerConfirmation = ::showServerConfirmation
                            )
                        },
                        modifier = Modifier.padding(padding)
                    )
                }
            }
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        message.value?.let { outState.putString(KEY_MESSAGE, it) }
        DemoCheckout.saveState(outState)
    }

    private fun showResult(outcome: CheckoutResult) {
        message.value = describe(outcome)
    }

    private fun showServerConfirmation(confirmation: ServerConfirmation) {
        message.value = listOfNotNull(message.value, describe(confirmation)).joinToString("\n")
    }

    private companion object {
        const val KEY_MESSAGE = "demo_message"
    }
}

@Composable
private fun CartScreen(
    message: String?,
    onPay: () -> Unit,
    modifier: Modifier = Modifier
) {

    Column(
        modifier = modifier
            .fillMaxSize()
            .padding(24.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp)
    ) {
        Text("Twój koszyk", style = MaterialTheme.typography.headlineSmall)

        Card(modifier = Modifier.fillMaxWidth()) {
            Row(
                modifier = Modifier.padding(16.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(16.dp)
            ) {
                Box(
                    modifier = Modifier
                        .size(56.dp)
                        .background(
                            MaterialTheme.colorScheme.primaryContainer,
                            RoundedCornerShape(12.dp)
                        ),
                    contentAlignment = Alignment.Center
                ) {
                    Text("\uD83C\uDFA7", style = MaterialTheme.typography.titleLarge)
                }
                Column(modifier = Modifier.weight(1f)) {
                    Text(DemoCart.PRODUCT_NAME, style = MaterialTheme.typography.titleMedium)
                    Text("1 szt.", style = MaterialTheme.typography.bodySmall)
                }
                Text(DemoCart.formattedAmount(), style = MaterialTheme.typography.titleMedium)
            }
        }

        Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text(
                "Do zapłaty",
                style = MaterialTheme.typography.titleMedium,
                modifier = Modifier.weight(1f)
            )
            Text(
                DemoCart.formattedAmount(),
                style = MaterialTheme.typography.headlineSmall,
                fontWeight = FontWeight.Bold
            )
        }

        Button(
            modifier = Modifier
                .fillMaxWidth()
                .height(52.dp),
            onClick = onPay
        ) {
            Text("Zapłać ${DemoCart.formattedAmount()}")
        }

        message?.let {
            Spacer(Modifier.height(4.dp))
            Text(it, style = MaterialTheme.typography.bodyMedium)
        }
    }
}

/**
 * Wording for the demo only.
 *
 * A real shop releases the order from the webhook, never from this callback: the sheet
 * reports what the payer saw, the backend decides what was actually paid.
 */
private fun describe(outcome: CheckoutResult): String = when (outcome) {
    is CheckoutResult.Succeeded -> "Płatność zakończona. Sklep potwierdzi zamówienie."
    is CheckoutResult.Pending -> "Płatność w toku. Czekamy na potwierdzenie."
    is CheckoutResult.Failed -> if (outcome.error == MobileCheckoutError.Indeterminate) {
        // Never offer a retry here: the first payment may exist.
        "Nie wiemy, czy płatność została utworzona. Sprawdź zamówienie, zanim zapłacisz ponownie."
    } else {
        "Płatność nie powiodła się. Spróbuj ponownie."
    }
    CheckoutResult.Cancelled -> "Płatność anulowana."
}

/** The backend's verdict, from the verified SimPay notification. */
private fun describe(confirmation: ServerConfirmation): String = when (confirmation) {
    ServerConfirmation.Paid -> "Sklep potwierdził płatność. Zamówienie opłacone."
    ServerConfirmation.NotYet -> "Sklep nie ma jeszcze potwierdzenia. Zamówienie czeka na płatność."
}

