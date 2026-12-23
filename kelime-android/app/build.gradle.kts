plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Sürüm adı web uygulamasındaki APP_VERSION'dan okunur; iki yerde ayrı tutulmaz.
val appVersion = Regex("APP_VERSION = '([0-9.]+)'")
    .find(rootDir.resolve("../kelime/index.html").readText())?.groupValues?.get(1) ?: "0.0.0"

android {
    namespace = "com.efam.english"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.efam.english"
        minSdk = 24
        targetSdk = 34
        versionCode = (System.getenv("GITHUB_RUN_NUMBER") ?: "1").toInt()
        versionName = appVersion
    }

    signingConfigs {
        // Kişisel kullanım için sabit imza: yeni APK eskisinin üzerine kurulur, ilerleme silinmez.
        create("shared") {
            storeFile = file("../keystore/efam-english.jks")
            storePassword = "efamenglish"
            keyAlias = "efam"
            keyPassword = "efamenglish"
        }
    }
    buildTypes {
        getByName("debug") { signingConfig = signingConfigs.getByName("shared") }
        getByName("release") {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName("shared")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}

dependencies {
    implementation("androidx.core:core:1.13.1")
    implementation("androidx.webkit:webkit:1.11.0")
}
