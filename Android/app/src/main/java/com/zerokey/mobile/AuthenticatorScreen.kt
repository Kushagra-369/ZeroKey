package com.zerokey.mobile

import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.os.Build
import android.os.PersistableBundle
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay

private val AuthBackground = Color(0xFF070B09)
private val AuthEmerald = Color(0xFF00E59B)
private val AuthSurface = Color(0xFF101A15)
private val AuthMuted = Color(0xFF91A69A)
private val AuthWarn = Color(0xFFFF6B6B)

@Composable
fun AuthenticatorScreen(
    onScanEnrollmentQr: () -> Unit,
    onBack: () -> Unit
) {
    val context = LocalContext.current

    val loaded = remember {
        runCatching { TotpStore.loadCredential(context) }.getOrNull()
    }
    var loadError by remember {
        mutableStateOf(
            if (TotpStore.hasCredential(context) && loaded == null) {
                "Unable to decrypt stored authenticator key."
            } else {
                null
            }
        )
    }

    var currentCode by remember { mutableStateOf("------") }
    var remaining by remember { mutableIntStateOf(30) }
    var copied by remember { mutableStateOf(false) }

    DisposableEffect(loaded) {
        onDispose {
            loaded?.second?.fill(0)
        }
    }

    if (loaded != null) {
        val (meta, secret) = loaded

        LaunchedEffect(loaded, meta.periodSeconds) {
            while (true) {
                val now = System.currentTimeMillis()
                currentCode = TotpEngine.generateCode(
                    secret = secret,
                    timestampMs = now,
                    periodSeconds = meta.periodSeconds,
                    digits = meta.digits
                )
                remaining = TotpEngine.secondsRemaining(now, meta.periodSeconds)
                delay(250L)
            }
        }

        LaunchedEffect(copied) {
            if (copied) {
                delay(2000L)
                copied = false
            }
        }

        val urgent = remaining <= 5
        val accent = if (urgent) AuthWarn else AuthEmerald
        val progress = (remaining.toFloat() / meta.periodSeconds.toFloat()).coerceIn(0f, 1f)

        Text(
            "AUTHENTICATOR",
            color = AuthEmerald,
            fontWeight = FontWeight.Bold,
            fontSize = 18.sp,
            letterSpacing = 2.sp
        )

        Spacer(Modifier.height(20.dp))

        Card(
            modifier = Modifier.fillMaxWidth(),
            colors = CardDefaults.cardColors(containerColor = AuthSurface),
            shape = RoundedCornerShape(20.dp)
        ) {
            Column(
                modifier = Modifier.padding(24.dp),
                horizontalAlignment = Alignment.CenterHorizontally
            ) {
                Text(
                    "● ACTIVE",
                    color = AuthEmerald,
                    fontSize = 11.sp,
                    fontWeight = FontWeight.Bold,
                    letterSpacing = 1.5.sp
                )
                Spacer(Modifier.height(10.dp))
                Text(
                    meta.issuer.uppercase(),
                    color = AuthEmerald,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Bold,
                    letterSpacing = 2.sp
                )
                Spacer(Modifier.height(4.dp))
                Text(
                    meta.accountLabel,
                    color = Color.White,
                    fontSize = 15.sp
                )

                Spacer(Modifier.height(24.dp))

                Text(
                    TotpEngine.formatCode(currentCode),
                    color = accent,
                    fontSize = 42.sp,
                    fontWeight = FontWeight.Bold,
                    fontFamily = FontFamily.Monospace,
                    letterSpacing = 4.sp
                )

                Spacer(Modifier.height(18.dp))

                LinearProgressIndicator(
                    progress = { progress },
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(6.dp),
                    color = accent,
                    trackColor = Color(0xFF1D2D24)
                )

                Spacer(Modifier.height(10.dp))

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween
                ) {
                    Text(
                        "RFC 6238 · SHA-1 · 6 DIGITS",
                        color = AuthMuted,
                        fontSize = 11.sp
                    )
                    Text(
                        "${remaining}s",
                        color = accent,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Bold
                    )
                }

                Spacer(Modifier.height(22.dp))

                Button(
                    onClick = {
                        copySensitiveCode(context, currentCode)
                        copied = true
                    },
                    modifier = Modifier.fillMaxWidth(),
                    colors = ButtonDefaults.buttonColors(
                        containerColor = AuthEmerald,
                        contentColor = AuthBackground
                    )
                ) {
                    Text(
                        if (copied) "COPIED" else "COPY 6-DIGIT CODE",
                        fontWeight = FontWeight.Bold
                    )
                }
            }
        }

        Spacer(Modifier.height(16.dp))

        Text(
            "Enter this 6-digit code on your ZeroKey desktop during login.",
            color = AuthMuted,
            fontSize = 13.sp
        )

        Spacer(Modifier.height(12.dp))

        TextButton(onClick = onScanEnrollmentQr) {
            Text("RE-ENROLL WITH NEW QR", color = AuthMuted)
        }
    } else {
        Card(
            modifier = Modifier.fillMaxWidth(),
            colors = CardDefaults.cardColors(containerColor = AuthSurface),
            shape = RoundedCornerShape(20.dp)
        ) {
            Column(
                modifier = Modifier.padding(24.dp),
                horizontalAlignment = Alignment.CenterHorizontally
            ) {
                Text(
                    "NO AUTHENTICATOR ENROLLED",
                    color = AuthEmerald,
                    fontWeight = FontWeight.Bold,
                    fontSize = 15.sp
                )
                Spacer(Modifier.height(12.dp))
                Text(
                    loadError
                        ?: "Scan the Layer 4 TOTP setup QR shown on your ZeroKey desktop to activate this authenticator.",
                    color = if (loadError != null) AuthWarn else Color.White,
                    fontSize = 14.sp
                )
            }
        }

        Spacer(Modifier.height(20.dp))

        Button(
            onClick = onScanEnrollmentQr,
            modifier = Modifier.fillMaxWidth(),
            colors = ButtonDefaults.buttonColors(
                containerColor = AuthEmerald,
                contentColor = AuthBackground
            )
        ) {
            Text("SCAN TOTP SETUP QR", fontWeight = FontWeight.Bold)
        }
    }

    Spacer(Modifier.height(12.dp))

    OutlinedButton(
        onClick = onBack,
        modifier = Modifier.fillMaxWidth()
    ) {
        Text("BACK TO HOME", color = AuthEmerald, fontWeight = FontWeight.Bold)
    }
}

private fun copySensitiveCode(context: Context, code: String) {
    val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        ?: return
    val clip = ClipData.newPlainText("ZeroKey TOTP", code)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        clip.description.extras = PersistableBundle().apply {
            putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true)
        }
    }
    clipboard.setPrimaryClip(clip)
}
