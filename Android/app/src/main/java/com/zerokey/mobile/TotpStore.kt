package com.zerokey.mobile

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

data class StoredTotpMetadata(
    val issuer: String,
    val accountLabel: String,
    val algorithm: String,
    val digits: Int,
    val periodSeconds: Int,
    val enrolledAtMs: Long
)

/**
 * Persists the enrolled TOTP secret encrypted at rest using a non-exportable
 * Android Keystore AES-256-GCM key. Never logs secret material.
 */
object TotpStore {
    private const val KEYSTORE_PROVIDER = "AndroidKeyStore"
    private const val KEY_ALIAS = "zerokey_totp_aes_key_v1"
    private const val CIPHER_TRANSFORMATION = "AES/GCM/NoPadding"
    private const val GCM_TAG_BITS = 128

    private const val PREFS_NAME = "zerokey_totp_store"
    private const val KEY_CIPHERTEXT = "secret_ct"
    private const val KEY_IV = "secret_iv"
    private const val KEY_ISSUER = "issuer"
    private const val KEY_ACCOUNT = "account_label"
    private const val KEY_ALGORITHM = "algorithm"
    private const val KEY_DIGITS = "digits"
    private const val KEY_PERIOD = "period_seconds"
    private const val KEY_ENROLLED_AT = "enrolled_at_ms"
    private const val KEY_LAST_USER_ID = "last_paired_user_id"

    private fun getOrCreateKey(): SecretKey {
        val store = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
        val existing = store.getKey(KEY_ALIAS, null) as? SecretKey
        if (existing != null) return existing

        val generator = KeyGenerator.getInstance(
            KeyProperties.KEY_ALGORITHM_AES,
            KEYSTORE_PROVIDER
        )
        val spec = KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .setRandomizedEncryptionRequired(true)
            .build()

        generator.init(spec)
        return generator.generateKey()
    }

    private fun prefs(context: Context) =
        context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun saveLastPairedUserId(context: Context, userId: String) {
        prefs(context).edit().putString(KEY_LAST_USER_ID, userId).commit()
    }

    fun getLastPairedUserId(context: Context): String? {
        return prefs(context).getString(KEY_LAST_USER_ID, null)?.takeIf { it.isNotBlank() }
    }

    fun hasCredential(context: Context): Boolean {
        val p = prefs(context)
        return p.contains(KEY_CIPHERTEXT) && p.contains(KEY_IV)
    }

    fun saveCredential(
        context: Context,
        metadata: StoredTotpMetadata,
        secretBytes: ByteArray
    ) {
        val key = getOrCreateKey()
        val cipher = Cipher.getInstance(CIPHER_TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, key)
        val iv = cipher.iv
        val ciphertext = cipher.doFinal(secretBytes)

        val ctB64 = Base64.encodeToString(ciphertext, Base64.NO_WRAP)
        val ivB64 = Base64.encodeToString(iv, Base64.NO_WRAP)

        val ok = prefs(context).edit()
            .putString(KEY_CIPHERTEXT, ctB64)
            .putString(KEY_IV, ivB64)
            .putString(KEY_ISSUER, metadata.issuer)
            .putString(KEY_ACCOUNT, metadata.accountLabel)
            .putString(KEY_ALGORITHM, metadata.algorithm)
            .putInt(KEY_DIGITS, metadata.digits)
            .putInt(KEY_PERIOD, metadata.periodSeconds)
            .putLong(KEY_ENROLLED_AT, metadata.enrolledAtMs)
            .commit()

        check(ok) { "Failed to persist encrypted TOTP credential." }
    }

    fun loadCredential(context: Context): Pair<StoredTotpMetadata, ByteArray>? {
        val p = prefs(context)
        val ctB64 = p.getString(KEY_CIPHERTEXT, null) ?: return null
        val ivB64 = p.getString(KEY_IV, null) ?: return null

        val key = getOrCreateKey()
        val iv = Base64.decode(ivB64, Base64.NO_WRAP)
        val ciphertext = Base64.decode(ctB64, Base64.NO_WRAP)

        val cipher = Cipher.getInstance(CIPHER_TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(GCM_TAG_BITS, iv))
        val secretBytes = cipher.doFinal(ciphertext)

        val meta = StoredTotpMetadata(
            issuer = p.getString(KEY_ISSUER, "ZeroKey") ?: "ZeroKey",
            accountLabel = p.getString(KEY_ACCOUNT, "ZeroKey Account") ?: "ZeroKey Account",
            algorithm = p.getString(KEY_ALGORITHM, "SHA1") ?: "SHA1",
            digits = p.getInt(KEY_DIGITS, 6),
            periodSeconds = p.getInt(KEY_PERIOD, 30),
            enrolledAtMs = p.getLong(KEY_ENROLLED_AT, 0L)
        )
        return meta to secretBytes
    }

    fun clearCredential(context: Context) {
        prefs(context).edit()
            .remove(KEY_CIPHERTEXT)
            .remove(KEY_IV)
            .remove(KEY_ISSUER)
            .remove(KEY_ACCOUNT)
            .remove(KEY_ALGORITHM)
            .remove(KEY_DIGITS)
            .remove(KEY_PERIOD)
            .remove(KEY_ENROLLED_AT)
            .commit()
    }
}
