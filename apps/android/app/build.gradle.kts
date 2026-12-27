// OpenBizBooks Android — 10% thin native host (ARCHITECTURE 三.1). The UI and the Rust/WASM
// kernel are the shared web bundle (copied into src/main/assets/web by scripts/build-android.sh).
// Native: on-device STT, ML Kit receipt OCR, biometric lock, share sheet.
import java.io.FileInputStream
import java.util.Properties

plugins {
    id("com.android.application")
}

android {
    namespace = "com.openbizbooks.app"
    compileSdk = 37

    buildFeatures {
        buildConfig = true
    }

    defaultConfig {
        applicationId = "com.openbizbooks.app"
        minSdk = 26
        targetSdk = 36
        // scripts/build-android.sh passes the git commit count, so every build is newer than the last
        // and AppUpdater can compare versionCode with cloud …/v1/app/android/latest.
        val obbCode = (project.findProperty("obbVersionCode") as String?)?.toInt() ?: 1
        versionCode = obbCode
        versionName = "0.1.$obbCode"
    }

    flavorDimensions += "channel"
    productFlavors {
        create("sideload") {
            dimension = "channel"
            applicationId = "com.openbizbooks.app"
            buildConfigField("boolean", "ENABLE_SELF_UPDATE", "true")
        }
        create("play") {
            dimension = "channel"
            applicationId = "ca.joshmoney.app"
            buildConfigField("boolean", "ENABLE_SELF_UPDATE", "false")
            val playCode = (project.findProperty("playVersionCode") as String?)?.toInt() ?: 43
            val playName = (project.findProperty("playVersionName") as String?) ?: "3.0.0"
            versionCode = playCode
            versionName = playName
        }
    }

    // Self-update needs every APK signed with the same key (else Android refuses the upgrade and the
    // owner would have to uninstall = lose the on-phone ledger). Key lives in APP/00 (backed up);
    // it is this Mac's original debug key, so phones already running a debug build upgrade in place.
    val obbKey = file(System.getProperty("user.home") + "/Desktop/APP/00/projects/OpenBizBooks/android/signing.keystore")
    if (obbKey.exists()) {
        signingConfigs.getByName("debug") {
            storeFile = obbKey
            storePassword = "android"
            keyAlias = "androiddebugkey"
            keyPassword = "android"
        }
    }

    // Play Store upload signing: APP/00 vault only (play-upload.properties + play-upload.keystore, alias
    // joshmoney-upload). No fallback to the retired 05JoshMoney checkout, so that folder can be removed.
    val jmPropsFile = file(System.getProperty("user.home") + "/Desktop/APP/00/projects/OpenBizBooks/android/play-upload.properties")
        .takeIf { it.exists() }
    if (jmPropsFile != null) {
        val jmProps = Properties().apply { FileInputStream(jmPropsFile).use { load(it) } }
        val storeRel = jmProps.getProperty("MYAPP_UPLOAD_STORE_FILE", "").trim()
        val storeFileObj = if (storeRel.startsWith("/")) {
            file(storeRel)
        } else {
            val appRel = jmPropsFile.parentFile.resolve("app/$storeRel")
            if (appRel.exists()) appRel else jmPropsFile.parentFile.resolve(storeRel)
        }
        if (storeFileObj.exists()) {
            signingConfigs.create("playRelease") {
                storeFile = storeFileObj
                storePassword = jmProps.getProperty("MYAPP_UPLOAD_STORE_PASSWORD")
                keyAlias = jmProps.getProperty("MYAPP_UPLOAD_KEY_ALIAS")
                keyPassword = jmProps.getProperty("MYAPP_UPLOAD_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfigs.findByName("playRelease")?.let { signingConfig = it }
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    androidResources {
        noCompress += listOf("wasm")
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.19.0")
    implementation("androidx.activity:activity:1.13.0")
    implementation("androidx.webkit:webkit:1.12.1")
    implementation("androidx.biometric:biometric:1.1.0")
    implementation("com.google.android.gms:play-services-auth:21.1.1") // Drive drive.file AuthorizationClient
    implementation("com.google.android.gms:play-services-mlkit-text-recognition:19.0.1")
    implementation("com.google.android.gms:play-services-mlkit-text-recognition-chinese:16.0.1")
}
