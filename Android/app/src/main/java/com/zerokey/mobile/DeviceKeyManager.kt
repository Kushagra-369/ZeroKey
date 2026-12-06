
package com.zerokey.mobile

import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyProperties
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.Signature
import java.security.spec.ECGenParameterSpec

object DeviceKeyManager {

    private const val KEY_ALIAS = "zerokey_phone_identity_v1"

    private const val STORE = "AndroidKeyStore"

    fun generateIdentity(): Boolean {
        val store = KeyStore.getInstance(STORE)
        store.load(null)

        if (store.containsAlias(KEY_ALIAS)) return true

        val generator = KeyPairGenerator.getInstance(
            KeyProperties.KEY_ALGORITHM_EC,
            STORE
        )

        val builder = KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_SIGN or
                    KeyProperties.PURPOSE_VERIFY
        )
            .setAlgorithmParameterSpec(
                ECGenParameterSpec("secp256r1")
            )
            .setDigests(KeyProperties.DIGEST_SHA256)
            .setUserAuthenticationRequired(true)
            .setInvalidatedByBiometricEnrollment(true)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            builder.setUserAuthenticationParameters(
                0,
                KeyProperties.AUTH_BIOMETRIC_STRONG
            )
        } else {
            builder.setUserAuthenticationValidityDurationSeconds(-1)
        }

        generator.initialize(builder.build())
        generator.generateKeyPair()

        return true
    }

    fun getPublicKey(): ByteArray {
        val store = KeyStore.getInstance(STORE)
        store.load(null)

        val certificate = store.getCertificate(KEY_ALIAS)
            ?: error("Phone identity not found")

        return certificate.publicKey.encoded
    }

    fun createSigningOperation(): Signature {
        val store = KeyStore.getInstance(STORE)
        store.load(null)

        val privateKey = store.getKey(
            KEY_ALIAS,
            null
        ) as? PrivateKey ?: error("Private key not found")

        return Signature.getInstance("SHA256withECDSA").apply {
            initSign(privateKey)
        }
    }

    fun getHardwareSecurityLevel(): String {
        val store = KeyStore.getInstance(STORE)
        store.load(null)

        val privateKey = store.getKey(
            KEY_ALIAS,
            null
        ) as? PrivateKey ?: error("Private key not found")

        val factory = KeyFactory.getInstance(
            privateKey.algorithm,
            STORE
        )

        val info = factory.getKeySpec(
            privateKey,
            KeyInfo::class.java
        )

        return if (Build.VERSION.SDK_INT >= 31) {
            when (info.securityLevel) {
                KeyProperties.SECURITY_LEVEL_STRONGBOX ->
                    "StrongBox"

                KeyProperties.SECURITY_LEVEL_TRUSTED_ENVIRONMENT ->
                    "Trusted Environment (TEE)"

                KeyProperties.SECURITY_LEVEL_SOFTWARE ->
                    "Software"

                else -> "Unknown"
            }
        } else {
            if (info.isInsideSecureHardware) "Hardware-backed"
            else "Software"
        }
    }


    fun verifySignature(
        message: ByteArray,
        signedData: ByteArray
    ): Boolean {
        val publicKey = java.security.KeyFactory
            .getInstance("EC")
            .generatePublic(
                java.security.spec.X509EncodedKeySpec(getPublicKey())
            )

        val verifier = java.security.Signature.getInstance("SHA256withECDSA")
        verifier.initVerify(publicKey)
        verifier.update(message)

        return verifier.verify(signedData)
    }

}
