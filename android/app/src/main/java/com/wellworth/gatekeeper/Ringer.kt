package com.wellworth.gatekeeper

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.MediaPlayer
import android.os.Handler
import android.os.Looper
import android.os.VibrationEffect
import android.os.Vibrator
import android.util.Log

/**
 * Plays every alert sound / vibration of the app, following the phone's "Alert sound mode":
 *  ring    – always ring (even when the phone is on silent), alarm volume raised if low
 *  auto    – follow the phone: ring on sound mode, vibrate on vibrate mode, nothing on silent
 *  vibrate – vibrate only
 *  silent  – no sound, no vibration (the pop-up still shows)
 */
object Ringer {
    const val RING = "ring"
    const val AUTO = "auto"
    const val VIBRATE = "vibrate"
    const val SILENT = "silent"
    val MODES = listOf(AUTO, RING, VIBRATE, SILENT)

    private val handler = Handler(Looper.getMainLooper())
    private var player: MediaPlayer? = null
    private var savedAlarmVolume: Int? = null
    private var appCtx: Context? = null

    fun mode(): String = Prefs.alertMode.takeIf { it in MODES } ?: AUTO

    /** "normal" / "vibrate" / "silent" – the phone's own ringer switch */
    fun phoneMode(ctx: Context): String = when (ctx.getSystemService(AudioManager::class.java).ringerMode) {
        AudioManager.RINGER_MODE_SILENT -> "silent"
        AudioManager.RINGER_MODE_VIBRATE -> "vibrate"
        else -> "normal"
    }

    fun start(ctx: Context, raw: Int, loop: Boolean, vibration: LongArray, maxMs: Long = 60_000) {
        handler.post { startNow(ctx.applicationContext, raw, loop, vibration, maxMs) }
    }

    private fun startNow(ctx: Context, raw: Int, loop: Boolean, vibration: LongArray, maxMs: Long) {
        stopNow()
        appCtx = ctx
        val m = mode()
        val phone = phoneMode(ctx)
        val sound = m == RING || (m == AUTO && phone == "normal")
        val vibrate = m == RING || m == VIBRATE || (m == AUTO && phone != "silent")
        if (sound) {
            val am = ctx.getSystemService(AudioManager::class.java)
            // "Always ring" uses the alarm channel (plays on silent too); "Follow phone" uses the ringtone volume
            val usage = if (m == RING) AudioAttributes.USAGE_ALARM else AudioAttributes.USAGE_NOTIFICATION_RINGTONE
            if (m == RING) {
                try {
                    val max = am.getStreamMaxVolume(AudioManager.STREAM_ALARM)
                    val cur = am.getStreamVolume(AudioManager.STREAM_ALARM)
                    val wanted = (max * 0.8).toInt().coerceAtLeast(1)
                    if (cur < wanted) { savedAlarmVolume = cur; am.setStreamVolume(AudioManager.STREAM_ALARM, wanted, 0) }
                } catch (e: Exception) { /* not allowed (e.g. Do Not Disturb) */ }
            }
            try {
                player = MediaPlayer().apply {
                    setAudioAttributes(AudioAttributes.Builder().setUsage(usage)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build())
                    setDataSource(ctx, Alerts.soundUri(ctx, raw))
                    isLooping = loop
                    setOnCompletionListener { if (!loop) stop() }
                    prepare()
                    start()
                }
            } catch (e: Exception) { Log.w(TAG, "sound failed", e) }
        }
        if (vibrate) {
            try {
                ctx.getSystemService(Vibrator::class.java)?.vibrate(VibrationEffect.createWaveform(vibration, if (loop) 0 else -1))
            } catch (e: Exception) { }
        }
        if (loop) handler.postDelayed({ stopNow() }, maxMs)
    }

    fun stop() { handler.post { stopNow() } }

    private fun stopNow() {
        handler.removeCallbacksAndMessages(null)
        try { player?.stop() } catch (e: Exception) { }
        try { player?.release() } catch (e: Exception) { }
        player = null
        val ctx = appCtx ?: return
        try { ctx.getSystemService(Vibrator::class.java)?.cancel() } catch (e: Exception) { }
        savedAlarmVolume?.let { v ->
            try { ctx.getSystemService(AudioManager::class.java).setStreamVolume(AudioManager.STREAM_ALARM, v, 0) } catch (e: Exception) { }
        }
        savedAlarmVolume = null
    }

    val VIB_REQUEST = longArrayOf(0, 700, 300, 700, 1200)
    val VIB_RESULT = longArrayOf(0, 400, 200, 400)
    val VIB_REJECT = longArrayOf(0, 800, 300, 800, 300, 800)
    val VIB_INFO = longArrayOf(0, 250)
}

/** Swiping the notification away stops the ringing. */
class StopRingReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) { Ringer.stop() }
}
