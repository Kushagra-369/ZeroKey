
package com.zerokey.mobile

import android.os.Bundle
import androidx.fragment.app.FragmentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

private val Background = Color(0xFF070B09)
private val Emerald = Color(0xFF00E59B)
private val SurfaceDark = Color(0xFF101A15)
private val Muted = Color(0xFF91A69A)

class MainActivity : FragmentActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        try {
            DeviceKeyManager.generateIdentity()
            val security = DeviceKeyManager.getHardwareSecurityLevel()
            android.util.Log.d("ZeroKey", "Key Security Level: $security")
        } catch (e: Exception) {
            android.util.Log.e("ZeroKey", "Key generation failed", e)
        }

        setContent {
            ZeroKeyApp(this)
        }
    }
}

@Composable
fun ZeroKeyApp(activity: FragmentActivity) {

    var status by remember {
        mutableStateOf("Identity ready. Verify your identity.")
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

                Spacer(modifier = Modifier.height(12.dp))

                Text(
                    "TRUSTED DEVICE AUTHENTICATION",
                    color = Muted,
                    fontSize = 11.sp,
                    letterSpacing = 2.sp
                )

                Spacer(modifier = Modifier.height(35.dp))

                Card(
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(20.dp),
                    colors = CardDefaults.cardColors(
                        containerColor = SurfaceDark
                    )
                ) {
                    Column(
                        modifier = Modifier.padding(24.dp),
                        horizontalAlignment = Alignment.CenterHorizontally
                    ) {
                        Text(
                            "DEVICE IDENTITY",
                            color = Emerald,
                            fontSize = 13.sp,
                            fontWeight = FontWeight.Bold
                        )

                        Spacer(modifier = Modifier.height(16.dp))

                        Text(
                            "Your phone is ready to become a trusted device.",
                            color = Color.White,
                            fontSize = 17.sp,
                            fontWeight = FontWeight.Medium
                        )

                        Spacer(modifier = Modifier.height(8.dp))

                        Text(
                            "Protected by Android Keystore and biometric authentication.",
                            color = Muted,
                            fontSize = 13.sp
                        )
                    }
                }

                Spacer(modifier = Modifier.height(28.dp))

                Button(
                    onClick = {
                        status = "Waiting for biometric verification..."

                        val signer = BiometricSigner(activity)

                        val challenge = "ZEROKey-BIOMETRIC-TEST-v1".toByteArray()

                        signer.sign(challenge) { result ->
                            result.fold(
                                onSuccess = { signature ->
                                    val verified = DeviceKeyManager.verifySignature(
                                        challenge,
                                        signature
                                    )

                                    status = if (verified) {
                                        "SUCCESS: Signature VERIFIED"
                                    } else {
                                        "FAILED: Signature verification failed"
                                    }

                                    android.util.Log.d(
                                        "ZeroKey",
                                        "ECDSA verification: $verified"
                                    )
                                },
                                onFailure = { error ->
                                    status = "FAILED: ${error.message}"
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
                    Text(
                        "TEST BIOMETRIC SIGNING",
                        fontWeight = FontWeight.Bold
                    )
                }

                Spacer(modifier = Modifier.height(16.dp))

                Text(
                    status,
                    color = Emerald,
                    fontSize = 13.sp
                )

                Spacer(modifier = Modifier.height(28.dp))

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
