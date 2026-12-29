package com.zerokey.mobile

import android.Manifest
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Bundle
import android.util.Base64
import android.util.Size
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.compose.setContent
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.Preview
import androidx.camera.core.ImageProxy
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import com.google.mlkit.vision.barcode.BarcodeScanner
import com.google.mlkit.vision.barcode.BarcodeScannerOptions
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.barcode.BarcodeScanning
import com.google.mlkit.vision.common.InputImage
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

private val Background = Color(0xFF070B09)
private val Emerald = Color(0xFF00E59B)
private val SurfaceDark = Color(0xFF101A15)
private val Muted = Color(0xFF91A69A)

private data class PairingPayload(
    val apiUrl: String,
    val pairingId: String,
    val userId: String,
    val laptopDeviceId: String,
    val token: String
)

private data class LoginApprovalPayload(
    val apiUrl: String,
    val approvalId: String,
    val challengeId: String,
    val userId: String,
    val laptopDeviceId: String,
    val approverDeviceId: String
)

class MainActivity : FragmentActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        try {
            DeviceKeyManager.generateIdentity()
            android.util.Log.d(
                "ZeroKey",
                "Key Security Level: ${DeviceKeyManager.getHardwareSecurityLevel()}"
            )
        } catch (e: Exception) {
            android.util.Log.e("ZeroKey", "Identity initialization failed", e)
        }

        setContent {
            ZeroKeyApp(this)
        }
    }
}

@Composable
fun ZeroKeyApp(activity: FragmentActivity) {

    var screen by remember { mutableStateOf("home") }
    var payload by remember { mutableStateOf<PairingPayload?>(null) }
    var approvalPayload by remember {
        mutableStateOf<LoginApprovalPayload?>(null)
    }
    var status by remember { mutableStateOf("Your phone is ready.") }
    var busy by remember { mutableStateOf(false) }

    val context = LocalContext.current

    val cameraPermission = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        if (granted) {
            screen = "scanner"
        } else {
            status = "Camera permission is required to scan the pairing QR."
        }
    }

    MaterialTheme {
        Surface(
            modifier = Modifier.fillMaxSize(),
            color = Background
        ) {
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(24.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.Center
            ) {

                Text(
                    "ZERO",
                    color = Color.White,
                    fontSize = 38.sp,
                    fontWeight = FontWeight.Bold,
                    letterSpacing = 5.sp
                )

                Text(
                    "KEY",
                    color = Emerald,
                    fontSize = 38.sp,
                    fontWeight = FontWeight.Bold,
                    letterSpacing = 5.sp
                )

                Spacer(Modifier.height(12.dp))

                Text(
                    "TRUSTED DEVICE AUTHENTICATION",
                    color = Muted,
                    fontSize = 11.sp,
                    letterSpacing = 2.sp
                )

                Spacer(Modifier.height(32.dp))

                when (screen) {

                    "home" -> {
                        Card(
                            modifier = Modifier.fillMaxWidth(),
                            colors = CardDefaults.cardColors(
                                containerColor = SurfaceDark
                            ),
                            shape = RoundedCornerShape(20.dp)
                        ) {
                            Column(Modifier.padding(22.dp)) {
                                Text(
                                    "DEVICE IDENTITY",
                                    color = Emerald,
                                    fontWeight = FontWeight.Bold
                                )

                                Spacer(Modifier.height(12.dp))

                                Text(
                                    "Your phone can become a trusted ZeroKey device.",
                                    color = Color.White,
                                    fontSize = 17.sp
                                )

                                Spacer(Modifier.height(8.dp))

                                Text(
                                    "Identity protected by Android Keystore and biometric authentication.",
                                    color = Muted,
                                    fontSize = 13.sp
                                )
                            }
                        }

                        Spacer(Modifier.height(24.dp))

                        Button(
                            onClick = {
                                if (
                                    ContextCompat.checkSelfPermission(
                                        context,
                                        Manifest.permission.CAMERA
                                    ) == PackageManager.PERMISSION_GRANTED
                                ) {
                                    screen = "scanner"
                                } else {
                                    cameraPermission.launch(
                                        Manifest.permission.CAMERA
                                    )
                                }
                            },
                            modifier = Modifier.fillMaxWidth(),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = Emerald,
                                contentColor = Background
                            )
                        ) {
                            Text("SCAN LAPTOP QR", fontWeight = FontWeight.Bold)
                        }

                        Spacer(Modifier.height(16.dp))

                        Text(
                            status,
                            color = Muted,
                            fontSize = 13.sp
                        )
                    }

                    "scanner" -> {
                        var diagInfo by remember { mutableStateOf("Initializing CameraX...") }
                        val scanLocked = remember { AtomicBoolean(false) }

                        Text(
                            "SCAN PAIRING QR",
                            color = Emerald,
                            fontWeight = FontWeight.Bold
                        )

                        Spacer(Modifier.height(16.dp))

                        QRScanner(
                            activity = activity,
                            scanLocked = scanLocked,
                            onDiag = { diagInfo = it },
                            onScanned = { raw ->
                                android.util.Log.d(
                                    "ZeroKey-QR",
                                    "[Stage 5] onScanned invoked: len=${raw.length}, prefix=${raw.take(32)}"
                                )
                                try {
                                    if (raw.startsWith("zerokey://p?")) {
                                        val (apiUrl, token) = parseCompactPairingUri(raw)
                                        android.util.Log.d(
                                            "ZeroKey-QR",
                                            "[Stage 6] Parsed compact URI: apiUrl=$apiUrl, tokenLen=${token.length}"
                                        )
                                        status = "Resolving pairing request..."
                                        resolveCompactPairing(
                                            apiUrl = apiUrl,
                                            token = token,
                                            onResolved = { resolved ->
                                                android.util.Log.d(
                                                    "ZeroKey-QR",
                                                    "[Stage 7] Resolved pairingId=${resolved.pairingId}"
                                                )
                                                ContextCompat.getMainExecutor(activity).execute {
                                                    payload = resolved
                                                    approvalPayload = null
                                                    screen = "review"
                                                    status = "Pairing QR verified."
                                                }
                                            },
                                            onError = { err ->
                                                android.util.Log.e(
                                                    "ZeroKey-QR",
                                                    "[Stage 7] Resolve failed: $err"
                                                )
                                                ContextCompat.getMainExecutor(activity).execute {
                                                    status = "Pairing resolve failed: $err"
                                                    scanLocked.set(false)
                                                }
                                            }
                                        )
                                    } else {
                                        val json = JSONObject(raw)
                                        android.util.Log.d(
                                            "ZeroKey-QR",
                                            "[Stage 6] Parsed legacy JSON type=${json.optString("type")}"
                                        )

                                        when (json.optString("type")) {
                                            "ZEROKEY_PHONE_PAIRING" -> {
                                                payload = parsePairingPayload(raw)
                                                approvalPayload = null
                                                screen = "review"
                                                status = "Pairing QR verified."
                                            }

                                            "ZEROKEY_LOGIN_APPROVAL" -> {
                                                approvalPayload = parseLoginApprovalPayload(raw)
                                                payload = null
                                                screen = "review"
                                                status = "Login approval QR verified."
                                            }

                                            else -> error("Unsupported ZeroKey QR type")
                                        }
                                    }
                                } catch (e: Exception) {
                                    android.util.Log.e("ZeroKey-QR", "[Stage 6] QR rejected: ${e.message}", e)
                                    status = "Non-ZeroKey / Invalid QR (${raw.take(40)}): ${e.message}"
                                    scanLocked.set(false)
                                }
                            }
                        )

                        Spacer(Modifier.height(12.dp))

                        Text(
                            diagInfo,
                            color = Emerald,
                            fontSize = 11.sp
                        )

                        Spacer(Modifier.height(8.dp))

                        Text(
                            status,
                            color = if (
                                status.contains("failed", ignoreCase = true) ||
                                status.contains("invalid", ignoreCase = true)
                            ) Color(0xFFFF6B6B) else Color.White,
                            fontSize = 13.sp
                        )

                        Text(
                            "Point your camera at the ZeroKey laptop QR.",
                            color = Muted,
                            fontSize = 13.sp
                        )

                        TextButton(onClick = { screen = "home" }) {
                            Text("CANCEL", color = Emerald)
                        }
                    }

                    "review" -> {
                        val data = payload

                        if (data != null) {

                        Text(
                            "PAIRING REQUEST",
                            color = Emerald,
                            fontWeight = FontWeight.Bold,
                            fontSize = 18.sp
                        )

                        Spacer(Modifier.height(20.dp))

                        Card(
                            modifier = Modifier.fillMaxWidth(),
                            colors = CardDefaults.cardColors(
                                containerColor = SurfaceDark
                            )
                        ) {
                            Column(Modifier.padding(18.dp)) {
                                Text("Laptop Device", color = Muted)
                                Text(
                                    data?.laptopDeviceId ?: "",
                                    color = Color.White,
                                    fontSize = 12.sp
                                )

                                Spacer(Modifier.height(12.dp))

                                Text("Pairing ID", color = Muted)
                                Text(
                                    data?.pairingId ?: "",
                                    color = Color.White,
                                    fontSize = 12.sp
                                )

                                Spacer(Modifier.height(12.dp))

                                Text("Backend", color = Muted)
                                Text(
                                    data?.apiUrl ?: "",
                                    color = Emerald,
                                    fontSize = 12.sp
                                )
                            }
                        }

                        Spacer(Modifier.height(20.dp))

                        Text(
                            "Only authorize if you initiated this pairing from your own laptop.",
                            color = Muted,
                            fontSize = 13.sp
                        )

                        Spacer(Modifier.height(20.dp))

                        Button(
                            enabled = !busy && data != null,
                            onClick = {
                                val current = payload ?: return@Button
                                busy = true
                                status = "Waiting for biometric verification..."

                                try {
                                    val deviceName = listOf(
    android.os.Build.MANUFACTURER,
    android.os.Build.MODEL
)
    .filter { it.isNotBlank() }
    .distinct()
    .joinToString(" ")
    .take(100)
    .ifBlank { "Android Device" }

                                    val publicKey = Base64.encodeToString(
                                        DeviceKeyManager.getPublicKey(),
                                        Base64.URL_SAFE or
                                            Base64.NO_WRAP or
                                            Base64.NO_PADDING
                                    )

                                    val message = JSONArray().apply {
                                        put("ZEROkey-PHONE-PAIRING-PROOF-v1")
                                        put(current.pairingId)
                                        put(current.userId)
                                        put(current.laptopDeviceId)
                                        put(current.token)
                                        put(deviceName)
                                        put(publicKey)
                                    }.toString().toByteArray(Charsets.UTF_8)

                                    BiometricSigner(activity).sign(message) { result ->
                                        result.fold(
                                            onSuccess = { signature ->
                                                val signatureEncoded =
                                                    Base64.encodeToString(
                                                        signature,
                                                        Base64.URL_SAFE or
                                                            Base64.NO_WRAP or
                                                            Base64.NO_PADDING
                                                    )

                                                Thread {
                                                    try {
                                                        submitPairing(
                                                            current,
                                                            deviceName,
                                                            publicKey,
                                                            signatureEncoded
                                                        )

                                                        activity.runOnUiThread {
                                                            busy = false
                                                            status = "Phone successfully registered."
                                                            screen = "success"
                                                        }
                                                    } catch (e: Exception) {
                                                        activity.runOnUiThread {
                                                            busy = false
                                                            status = "Pairing failed: ${e.message}"
                                                        }
                                                    }
                                                }.start()
                                            },
                                            onFailure = { error ->
                                                busy = false
                                                status = "Biometric verification failed: ${error.message}"
                                            }
                                        )
                                    }
                                } catch (e: Exception) {
                                    busy = false
                                    status = "Authorization error: ${e.message}"
                                }
                            },
                            modifier = Modifier.fillMaxWidth(),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = Emerald,
                                contentColor = Background
                            )
                        ) {
                            Text("AUTHORIZE PAIRING", fontWeight = FontWeight.Bold)
                        }

                        Spacer(Modifier.height(12.dp))

                        TextButton(
                            onClick = {
                                payload = null
                                screen = "scanner"
                            }
                        ) {
                            Text("CANCEL / RESCAN", color = Emerald)
                        }

                        Spacer(Modifier.height(12.dp))

                        Text(status, color = Muted, fontSize = 12.sp)

                        } else {
    val approvalData = approvalPayload

    Text(
        "LOGIN APPROVAL REQUEST",
        color = Emerald,
        fontWeight = FontWeight.Bold,
        fontSize = 18.sp
    )

    Spacer(Modifier.height(20.dp))

    Card(
        modifier = Modifier.fillMaxWidth(),
        colors = CardDefaults.cardColors(
            containerColor = SurfaceDark
        )
    ) {
        Column(Modifier.padding(18.dp)) {
            Text("Laptop Device", color = Muted)
            Text(
                approvalData?.laptopDeviceId ?: "",
                color = Color.White,
                fontSize = 12.sp
            )

            Spacer(Modifier.height(12.dp))

            Text("Approval ID", color = Muted)
            Text(
                approvalData?.approvalId ?: "",
                color = Color.White,
                fontSize = 12.sp
            )

            Spacer(Modifier.height(12.dp))

            Text("Backend", color = Muted)
            Text(
                approvalData?.apiUrl ?: "",
                color = Emerald,
                fontSize = 12.sp
            )
        }
    }

    Spacer(Modifier.height(20.dp))

    Text(
        "Only approve if you initiated this login on your own laptop.",
        color = Muted,
        fontSize = 13.sp
    )

    Spacer(Modifier.height(20.dp))

    Button(
        enabled = !busy && approvalData != null,
        onClick = {
            val current = approvalPayload ?: return@Button

            busy = true
            status = "Waiting for biometric verification..."

            val message = JSONArray().apply {
                put("ZEROKey-APPROVAL-v1")
                put(current.approvalId)
                put(current.challengeId)
                put(current.userId)
                put(current.laptopDeviceId)
                put(current.approverDeviceId)
                put("login")
                put("approve")
            }.toString().toByteArray(Charsets.UTF_8)

            BiometricSigner(activity).sign(message) { result ->
                result.fold(
                    onSuccess = { signature ->
                        val signatureEncoded = Base64.encodeToString(
                            signature,
                            Base64.URL_SAFE or
                                Base64.NO_WRAP or
                                Base64.NO_PADDING
                        )

                        Thread {
                            try {
                                submitLoginApproval(
                                    current,
                                    signatureEncoded
                                )

                                activity.runOnUiThread {
                                    busy = false
                                    status = "Login approved on trusted phone."
                                    screen = "approved"
                                }
                            } catch (e: Exception) {
                                activity.runOnUiThread {
                                    busy = false
                                    status = "Approval failed: ${e.message}"
                                }
                            }
                        }.start()
                    },
                    onFailure = { error ->
                        busy = false
                        status = "Biometric verification failed: ${error.message}"
                    }
                )
            }
        },
        modifier = Modifier.fillMaxWidth(),
        colors = ButtonDefaults.buttonColors(
            containerColor = Emerald,
            contentColor = Background
        )
    ) {
        Text("APPROVE LOGIN", fontWeight = FontWeight.Bold)
    }

    Spacer(Modifier.height(12.dp))

    TextButton(
        onClick = {
            payload = null
            approvalPayload = null
            screen = "scanner"
        }
    ) {
        Text("CANCEL / RESCAN", color = Emerald)
    }

    Spacer(Modifier.height(12.dp))

    Text(status, color = Muted, fontSize = 12.sp)
}
                    }

                    "approved" -> {
    Text(
        "LOGIN APPROVED",
        color = Emerald,
        fontSize = 22.sp,
        fontWeight = FontWeight.Bold
    )

    Spacer(Modifier.height(16.dp))

    Text(
        "Your login request has been approved. Complete the remaining login step on your laptop.",
        color = Color.White,
        fontSize = 16.sp
    )

    Spacer(Modifier.height(24.dp))

    Button(
        onClick = {
            payload = null
            approvalPayload = null
            status = "Your phone is ready."
            screen = "home"
        },
        colors = ButtonDefaults.buttonColors(
            containerColor = Emerald,
            contentColor = Background
        )
    ) {
        Text("DONE")
    }
}

                    "success" -> {
                        Text(
                            "DEVICE REGISTERED",
                            color = Emerald,
                            fontSize = 22.sp,
                            fontWeight = FontWeight.Bold
                        )

                        Spacer(Modifier.height(16.dp))

                        Text(
                            "Your phone is now registered with ZeroKey.",
                            color = Color.White,
                            fontSize = 16.sp
                        )

                        Spacer(Modifier.height(24.dp))

                        Button(
                            onClick = {
                                payload = null
                                approvalPayload = null
                                status = "Your phone is ready."
                                screen = "home"
                            },
                            colors = ButtonDefaults.buttonColors(
                                containerColor = Emerald,
                                contentColor = Background
                            )
                        ) {
                            Text("DONE")
                        }
                    }
                }

                Spacer(Modifier.height(24.dp))

                Text(
                    "ZERO TRUST. ZERO COMPROMISE.",
                    color = Emerald,
                    fontSize = 11.sp,
                    letterSpacing = 1.5.sp
                )
            }
        }
    }
}

private fun validateBackendApiUrl(rawUrl: String): String {
    val apiUrl = rawUrl.trim().trimEnd('/')
    val uri = Uri.parse(apiUrl)

    require(uri.scheme == "http" || uri.scheme == "https") {
        "Invalid backend protocol"
    }

    require(!uri.host.isNullOrBlank()) {
        "Backend host missing"
    }

    require(uri.userInfo == null && uri.query == null && uri.fragment == null) {
        "Invalid backend URL"
    }

    // HTTP is accepted only for private IPv4 LAN addresses (rejects localhost / 127.0.0.1).
    if (uri.scheme == "http") {
        val host = uri.host ?: error("Missing host")
        val parts = host.split(".")
        require(parts.size == 4 && parts.all {
            it.toIntOrNull() in 0..255
        }) {
            "HTTP pairing requires a private LAN IPv4 address"
        }

        val ip = parts.map { it.toInt() }
        val privateAddress =
            ip[0] == 10 ||
            (ip[0] == 172 && ip[1] in 16..31) ||
            (ip[0] == 192 && ip[1] == 168)

        require(privateAddress) {
            "HTTP backend must use a private LAN IP"
        }
    }

    return apiUrl
}

private fun validatePairingToken(token: String) {
    require(token.matches(Regex("^[A-Za-z0-9_-]{43}$"))) {
        "Invalid pairing token"
    }

    val decoded = Base64.decode(
        token,
        Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP
    )

    require(decoded.size == 32) {
        "Invalid token length"
    }
}

private fun parseCompactPairingUri(raw: String): Pair<String, String> {
    val uri = Uri.parse(raw)
    require(uri.scheme == "zerokey" && uri.host == "p") {
        "Invalid ZeroKey pairing URI"
    }
    val rawApiUrl = uri.getQueryParameter("u") ?: error("Missing backend URL")
    val token = uri.getQueryParameter("t") ?: error("Missing pairing token")
    val apiUrl = validateBackendApiUrl(rawApiUrl)
    validatePairingToken(token)
    return apiUrl to token
}

private fun resolveCompactPairing(
    apiUrl: String,
    token: String,
    onResolved: (PairingPayload) -> Unit,
    onError: (String) -> Unit
) {
    Executors.newSingleThreadExecutor().execute {
        var connection: HttpURLConnection? = null
        try {
            val endpoint = URL("$apiUrl/auth/phone-pairing/resolve?token=${Uri.encode(token)}")
            connection = (endpoint.openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = 8000
                readTimeout = 8000
            }
            val code = connection.responseCode
            val stream = if (code in 200..299) connection.inputStream else connection.errorStream
            val text = stream?.bufferedReader()?.use { it.readText() } ?: ""
            val json = JSONObject(text)
            if (code !in 200..299 || !json.optBoolean("success", false)) {
                onError(json.optString("message", "Could not resolve pairing (HTTP $code)"))
                return@execute
            }
            val data = json.getJSONObject("data")
            val pairingId = data.getString("pairing_id")
            val userId = data.getString("user_id")
            val laptopId = data.getString("laptop_device_id")
            UUID.fromString(pairingId)
            UUID.fromString(userId)
            UUID.fromString(laptopId)

            onResolved(
                PairingPayload(
                    apiUrl = apiUrl,
                    pairingId = pairingId,
                    userId = userId,
                    laptopDeviceId = laptopId,
                    token = token
                )
            )
        } catch (e: Exception) {
            onError(e.message ?: "Network error while resolving pairing")
        } finally {
            connection?.disconnect()
        }
    }
}

private fun parsePairingPayload(raw: String): PairingPayload {
    val json = JSONObject(raw)

    require(json.optString("type") == "ZEROKEY_PHONE_PAIRING") {
        "Wrong QR type"
    }

    require(json.optInt("version") == 1) {
        "Unsupported QR version"
    }

    val apiUrl = validateBackendApiUrl(json.getString("api_url"))

    val pairingId = json.getString("pairing_id")
    val userId = json.getString("user_id")
    val laptopId = json.getString("laptop_device_id")
    val token = json.getString("token")

    UUID.fromString(pairingId)
    UUID.fromString(userId)
    UUID.fromString(laptopId)
    validatePairingToken(token)

    return PairingPayload(
        apiUrl = apiUrl,
        pairingId = pairingId,
        userId = userId,
        laptopDeviceId = laptopId,
        token = token
    )
}

private fun parseLoginApprovalPayload(raw: String): LoginApprovalPayload {
    val json = JSONObject(raw)

    require(json.optString("type") == "ZEROKEY_LOGIN_APPROVAL") {
        "Wrong QR type"
    }

    require(json.optInt("version") == 1) {
        "Unsupported QR version"
    }

    val apiUrl = json.getString("api_url").trimEnd('/')
    val uri = Uri.parse(apiUrl)

    require(uri.scheme == "http" || uri.scheme == "https") {
        "Invalid backend protocol"
    }

    require(!uri.host.isNullOrBlank()) {
        "Backend host missing"
    }

    require(uri.userInfo == null && uri.query == null && uri.fragment == null) {
        "Invalid backend URL"
    }

    if (uri.scheme == "http") {
        val parts = (uri.host ?: "").split(".")

        require(parts.size == 4 && parts.all {
            it.toIntOrNull() in 0..255
        }) {
            "HTTP requires a private LAN IPv4 address"
        }

        val ip = parts.map { it.toInt() }

        val privateAddress =
            ip[0] == 10 ||
            (ip[0] == 172 && ip[1] in 16..31) ||
            (ip[0] == 192 && ip[1] == 168)

        require(privateAddress) {
            "HTTP backend must use a private LAN IP"
        }
    }

    val approvalId = json.getString("approval_id")
    val challengeId = json.getString("challenge_id")
    val userId = json.getString("user_id")
    val laptopId = json.getString("laptop_device_id")
    val approverId = json.getString("approver_device_id")

    listOf(approvalId, challengeId, userId, laptopId, approverId)
        .forEach { UUID.fromString(it) }

    return LoginApprovalPayload(
        apiUrl = apiUrl,
        approvalId = approvalId,
        challengeId = challengeId,
        userId = userId,
        laptopDeviceId = laptopId,
        approverDeviceId = approverId
    )
}

private fun submitLoginApproval(
    payload: LoginApprovalPayload,
    signature: String
) {
    val url = URL(
        "${payload.apiUrl}/auth/approvals/${payload.approvalId}/approve"
    )

    val connection = url.openConnection() as HttpURLConnection

    try {
        connection.requestMethod = "POST"
        connection.connectTimeout = 15000
        connection.readTimeout = 15000
        connection.doOutput = true
        connection.setRequestProperty(
            "Content-Type",
            "application/json"
        )
        connection.setRequestProperty(
            "Accept",
            "application/json"
        )

        val body = JSONObject().apply {
            put("approver_device_id", payload.approverDeviceId)
            put("signature", signature)
        }

        connection.outputStream.use { output ->
            output.write(body.toString().toByteArray(Charsets.UTF_8))
        }

        val responseCode = connection.responseCode

        val responseStream =
            if (responseCode in 200..299) {
                connection.inputStream
            } else {
                connection.errorStream
            }

        val responseText = responseStream
            ?.bufferedReader()
            ?.use { it.readText() }
            .orEmpty()

        val response = JSONObject(responseText)

        require(responseCode in 200..299) {
            response.optString(
                "message",
                "Server rejected login approval (HTTP $responseCode)"
            )
        }

       require(response.optBoolean("success")) {
    response.optString("message", "Approval failed.")
}

require(
    response.optJSONObject("data")?.optString("approval_status") == "approved"
) {
    "Server did not confirm approval."
}
    } finally {
        connection.disconnect()
    }
}

private fun submitPairing(
    payload: PairingPayload,
    deviceName: String,
    publicKey: String,
    signature: String
) {
    val endpoint =
        "${payload.apiUrl}/auth/phone-pairing/complete"

    val connection = URL(endpoint).openConnection() as HttpURLConnection

    try {
        connection.requestMethod = "POST"
        connection.connectTimeout = 10000
        connection.readTimeout = 10000
        connection.doOutput = true
        connection.setRequestProperty(
            "Content-Type",
            "application/json"
        )
        connection.setRequestProperty(
            "Accept",
            "application/json"
        )

        val body = JSONObject().apply {
            put("token", payload.token)
            put("phone_device_name", deviceName)
            put("phone_public_key", publicKey)
            put("signature", signature)
        }.toString()

        connection.outputStream.use {
            it.write(body.toByteArray(Charsets.UTF_8))
        }

        val responseCode = connection.responseCode
        val responseStream =
            if (responseCode in 200..299) {
                connection.inputStream
            } else {
                connection.errorStream
            }

        val response = responseStream?.bufferedReader()?.use {
            it.readText()
        } ?: ""

        val json = JSONObject(response)

        if (responseCode !in 200..299 || !json.optBoolean("success")) {
            throw IllegalStateException(
                json.optString("message", "Backend rejected pairing (HTTP $responseCode)")
            )
        }
    } finally {
        connection.disconnect()
    }
}

@Composable
private fun QRScanner(
    activity: FragmentActivity,
    scanLocked: AtomicBoolean,
    onDiag: (String) -> Unit,
    onScanned: (String) -> Unit
) {
    val executor = remember { Executors.newSingleThreadExecutor() }
    val frameCounter = remember { AtomicInteger(0) }
    val scanner = remember {
        android.util.Log.d("ZeroKey-QR", "[Stage 2] Initializing ML Kit BarcodeScanner (FORMAT_QR_CODE)")
        val options = BarcodeScannerOptions.Builder()
            .setBarcodeFormats(Barcode.FORMAT_QR_CODE)
            .build()

        BarcodeScanning.getClient(options)
    }

    DisposableEffect(Unit) {
        onDispose {
            android.util.Log.d("ZeroKey-QR", "[Stage 1] Disposing QRScanner")
            scanner.close()
            executor.shutdown()
        }
    }

    AndroidView(
        modifier = Modifier
            .fillMaxWidth()
            .height(380.dp),
        factory = { ctx ->
            val previewView = PreviewView(ctx).apply {
                scaleType = PreviewView.ScaleType.FILL_CENTER
            }

            val cameraProviderFuture =
                ProcessCameraProvider.getInstance(ctx)

            cameraProviderFuture.addListener(
                {
                    try {
                        val cameraProvider = cameraProviderFuture.get()
                        android.util.Log.d("ZeroKey-QR", "[Stage 1] CameraProvider obtained")

                        val preview = Preview.Builder().build().also {
                            it.surfaceProvider = previewView.surfaceProvider
                        }

                        val resolutionSelector = ResolutionSelector.Builder()
                            .setResolutionStrategy(
                                ResolutionStrategy(
                                    Size(1280, 720),
                                    ResolutionStrategy.FALLBACK_RULE_CLOSEST_HIGHER_THEN_LOWER
                                )
                            )
                            .build()

                        val analysis = ImageAnalysis.Builder()
                            .setResolutionSelector(resolutionSelector)
                            .setBackpressureStrategy(
                                ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST
                            )
                            .build()

                        analysis.setAnalyzer(executor) { imageProxy ->
                            processFrame(
                                proxy = imageProxy,
                                scanner = scanner,
                                scanLocked = scanLocked,
                                frameCounter = frameCounter,
                                onDiag = { msg ->
                                    ContextCompat.getMainExecutor(ctx).execute { onDiag(msg) }
                                },
                                onResult = { result ->
                                    ContextCompat.getMainExecutor(ctx).execute {
                                        onScanned(result)
                                    }
                                }
                            )
                        }

                        cameraProvider.unbindAll()

                        val camera = cameraProvider.bindToLifecycle(
                            activity,
                            CameraSelector.DEFAULT_BACK_CAMERA,
                            preview,
                            analysis
                        )
                        android.util.Log.d(
                            "ZeroKey-QR",
                            "[Stage 1] Camera bound: hasFlash=${camera.cameraInfo.hasFlashUnit()}, resInfo=${analysis.resolutionInfo?.resolution}"
                        )
                        ContextCompat.getMainExecutor(ctx).execute {
                            onDiag("CameraX bound (${analysis.resolutionInfo?.resolution ?: "pending"})")
                        }
                    } catch (e: Exception) {
                        android.util.Log.e(
                            "ZeroKey-QR",
                            "[Stage 1] Camera initialization failed",
                            e
                        )
                        ContextCompat.getMainExecutor(ctx).execute {
                            onDiag("CameraX init failed: ${e.message}")
                        }
                    }
                },
                ContextCompat.getMainExecutor(ctx)
            )

            previewView
        }
    )
}

private fun processFrame(
    proxy: ImageProxy,
    scanner: BarcodeScanner,
    scanLocked: AtomicBoolean,
    frameCounter: AtomicInteger,
    onDiag: (String) -> Unit,
    onResult: (String) -> Unit
) {
    val mediaImage = proxy.image
    val count = frameCounter.incrementAndGet()

    if (mediaImage == null || scanLocked.get()) {
        if (count % 30 == 1) {
            android.util.Log.d(
                "ZeroKey-QR",
                "[Stage 3] Skipped frame #$count (mediaImageNull=${mediaImage == null}, locked=${scanLocked.get()})"
            )
        }
        proxy.close()
        return
    }

    if (count % 30 == 1) {
        android.util.Log.d(
            "ZeroKey-QR",
            "[Stage 3] Frame #$count: ${proxy.width}x${proxy.height} rot=${proxy.imageInfo.rotationDegrees} fmt=${proxy.format}"
        )
        onDiag("Frames: $count (${proxy.width}x${proxy.height} rot=${proxy.imageInfo.rotationDegrees})")
    }

    val image = InputImage.fromMediaImage(
        mediaImage,
        proxy.imageInfo.rotationDegrees
    )

    scanner.process(image)
        .addOnSuccessListener { barcodes ->
            if (barcodes.isNotEmpty()) {
                val first = barcodes.first()
                val raw = first.rawValue
                android.util.Log.d(
                    "ZeroKey-QR",
                    "[Stage 4] ML Kit detected ${barcodes.size} barcode(s) on frame #$count: fmt=${first.format}, rawLen=${raw?.length}"
                )
                onDiag("Detected QR on frame #$count (len=${raw?.length ?: 0})")

                if (!raw.isNullOrBlank() &&
                    scanLocked.compareAndSet(false, true)
                ) {
                    onResult(raw)
                }
            }
        }
        .addOnFailureListener {
            android.util.Log.e("ZeroKey-QR", "[Stage 4] ML Kit failed on frame #$count", it)
            onDiag("ML Kit error: ${it.message}")
        }
        .addOnCompleteListener {
            proxy.close()
        }
}
