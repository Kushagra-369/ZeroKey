
package com.zerokey.mobile
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import java.security.Signature

class BiometricSigner(
    private val activity: FragmentActivity
) {

    fun sign(
        message: ByteArray,
        onResult: (Result<ByteArray>) -> Unit
    ) {
        try {
            val signature = DeviceKeyManager.createSigningOperation()

            val promptInfo = BiometricPrompt.PromptInfo.Builder()
                .setTitle("Authorize ZeroKey")
                .setSubtitle("Verify your identity to approve this request")
                .setDescription("Your private key will sign this authentication challenge.")
                .setNegativeButtonText("Cancel")
                .setAllowedAuthenticators(
                    BiometricManager.Authenticators.BIOMETRIC_STRONG
                )
                .build()

            val biometricPrompt = BiometricPrompt(
                activity,
                ContextCompat.getMainExecutor(activity),
                object : BiometricPrompt.AuthenticationCallback() {

                    override fun onAuthenticationSucceeded(
                        result: BiometricPrompt.AuthenticationResult
                    ) {
                        super.onAuthenticationSucceeded(result)

                        try {
                            val authorizedSignature =
                                result.cryptoObject?.signature
                                    ?: throw IllegalStateException(
                                        "Authorized signing operation unavailable"
                                    )

                            authorizedSignature.update(message)

                            val signedData = authorizedSignature.sign()

                            onResult(Result.success(signedData))

                        } catch (error: Exception) {
                            onResult(Result.failure(error))
                        }
                    }

                    override fun onAuthenticationError(
                        errorCode: Int,
                        errString: CharSequence
                    ) {
                        super.onAuthenticationError(errorCode, errString)

                        onResult(
                            Result.failure(
                                Exception(errString.toString())
                            )
                        )
                    }
                }
            )

            biometricPrompt.authenticate(
                promptInfo,
                BiometricPrompt.CryptoObject(signature)
            )

        } catch (error: Exception) {
            onResult(Result.failure(error))
        }
    }
}
