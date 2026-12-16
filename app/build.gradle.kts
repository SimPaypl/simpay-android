import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
}

/**
 * Optional demo settings, kept in `local.properties` (git-ignored) instead of on screen,
 * so the demo screen stays a plain shop. With none of them the demo runs fully offline.
 *
 * - `demo.backendUrl`, `demo.backendUserToken`: backend mode, the way a real app works.
 * - `demo.simpayBaseUrl`: debug only, points the SDK at the local SimPay stub.
 * - `simpay.serviceId`, `simpay.apiKey`, `simpay.payerIp`: debug only, session created
 *   in the app with the merchant API key.
 */
val demoProperties: Provider<Properties> = providers
    .fileContents(rootProject.layout.projectDirectory.file("local.properties"))
    .asText
    .map { text -> Properties().apply { text.reader().use { load(it) } } }
    .orElse(Properties())

fun demoProperty(name: String): String =
    demoProperties.get().getProperty(name).orEmpty()

/** A Java string literal for buildConfigField. */
fun javaString(value: String): String =
    "\"" + value.replace("\\", "\\\\").replace("\"", "\\\"") + "\""

android {
    namespace = "pl.simpay.android.demo"
    compileSdk {
        version = release(37)
    }

    defaultConfig {
        applicationId = "pl.simpay.android.demo"
        // The SDK itself supports 21; Compose Material requires 23, so the demo cannot
        // follow it any lower. This caps the demo, never the SDK.
        minSdk = 23
        targetSdk = 37
        versionCode = 1
        versionName = "1.0"


        // Backend mode. Neither is a merchant secret: the URL is public, and the user
        // token stands in for the login of your own app.
        buildConfigField("String", "DEMO_BACKEND_URL", javaString(demoProperty("demo.backendUrl")))
        buildConfigField("String", "DEMO_BACKEND_USER_TOKEN", javaString(demoProperty("demo.backendUserToken")))
    }

    buildTypes {
        debug {
            // Declared for debug only: a release BuildConfig has no field the merchant API
            // key could be compiled into, whatever local.properties holds. CI checks the
            // release APK for it.
            buildConfigField("String", "SIMPAY_SERVICE_ID", javaString(demoProperty("simpay.serviceId")))
            buildConfigField("String", "SIMPAY_API_KEY", javaString(demoProperty("simpay.apiKey")))
            buildConfigField("String", "SIMPAY_PAYER_IP", javaString(demoProperty("simpay.payerIp")))
            buildConfigField("String", "DEMO_SIMPAY_BASE_URL", javaString(demoProperty("demo.simpayBaseUrl")))
        }
        release {
            optimization {
                enable = false
            }
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_11
        targetCompatibility = JavaVersion.VERSION_11
    }
    buildFeatures {
        compose = true
        buildConfig = true
    }
}

dependencies {
    implementation(project(":sdk"))

    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.compose.material3)
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.ui.graphics)
    implementation(libs.androidx.compose.ui.tooling.preview)
    implementation(libs.androidx.core.ktx)
    implementation("androidx.fragment:fragment-ktx:1.8.9")
    implementation(libs.androidx.lifecycle.runtime.ktx)
    debugImplementation(libs.androidx.compose.ui.tooling)

    // The demo tests only its backend client; the SDK has its own unit tests.
    testImplementation(libs.junit)
    testImplementation("org.json:json:20231013")
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.10.2")
}
