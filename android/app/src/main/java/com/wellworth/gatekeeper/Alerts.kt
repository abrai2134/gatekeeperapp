package com.wellworth.gatekeeper

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.graphics.drawable.Icon
import android.media.AudioAttributes
import android.media.MediaPlayer
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.util.Log
import android.widget.Toast
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import org.json.JSONObject

/** Receives alerts from the server (Firebase) even when the app is closed. */
class GateMessagingService : FirebaseMessagingService() {
    override fun onNewToken(token: String) {
        Prefs.init(this)
        Prefs.fcmToken = token
        Prefs.registeredFor = null
        Push.register()
    }

    override fun onMessageReceived(message: RemoteMessage) {
        Prefs.init(this)
        Alerts.handle(this, message.data)
    }
}

object Alerts {
    // v2: own bundled sounds (Android does not allow changing the sound of an existing channel)
    // one channel per unit sound (1-6) so each unit rings differently
    val SOUND_NAMES = arrayOf("Siren", "Rising", "Ding-dong", "Fast beep", "Horn", "Trill")
    private val FULL = intArrayOf(R.raw.ww_s1, R.raw.ww_s2, R.raw.ww_s3, R.raw.ww_s4, R.raw.ww_s5, R.raw.ww_s6)
    private val SHORT = intArrayOf(R.raw.ww_s1_short, R.raw.ww_s2_short, R.raw.ww_s3_short, R.raw.ww_s4_short, R.raw.ww_s5_short, R.raw.ww_s6_short)
    fun soundNo(v: String?): Int = (v?.toIntOrNull() ?: 1).coerceIn(1, 6)
    fun fullSound(n: Int) = FULL[n - 1]
    fun shortSound(n: Int) = SHORT[n - 1]
    fun requestChannel(n: Int) = "gate_req_s$n"
    fun infoChannel(n: Int) = "gate_info_s$n"
    val CH_REQUEST = requestChannel(1)
    const val CH_APPROVED = "gate_approved_v2"
    const val CH_REJECTED = "gate_rejected_v2"
    const val TEST_ID = 999_999

    fun soundUri(ctx: Context, raw: Int): Uri = Uri.parse("android.resource://${ctx.packageName}/$raw")

    fun createChannels(ctx: Context) {
        val nm = ctx.getSystemService(NotificationManager::class.java)
        for (old in listOf("gate_requests", "gate_results", "gate_requests_v2", "gate_info_v1")) nm.deleteNotificationChannel(old)
        val alarmAttrs = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_ALARM) // uses alarm volume: plays even when ringer is on silent/vibrate
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build()
        fun channel(id: String, name: String, desc: String, raw: Int, vib: LongArray) =
            NotificationChannel(id, name, NotificationManager.IMPORTANCE_HIGH).apply {
                description = desc
                setSound(soundUri(ctx, raw), alarmAttrs)
                enableVibration(true)
                vibrationPattern = vib
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
                setBypassDnd(true)
            }
        val infoAttrs = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_NOTIFICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build()
        val perUnit = (1..6).flatMap { n ->
            listOf(
                channel(requestChannel(n), "Entry requests – sound $n (${SOUND_NAMES[n - 1]})",
                    "Full-screen alert for units that use the ${SOUND_NAMES[n - 1]} sound", fullSound(n), longArrayOf(0, 700, 300, 700, 300, 700)),
                // small pop-up (not full-screen) for IN / OUT updates to admins
                NotificationChannel(infoChannel(n), "IN / OUT updates – sound $n (${SOUND_NAMES[n - 1]})", NotificationManager.IMPORTANCE_HIGH).apply {
                    description = "Small pop-up when someone is marked OUT or a request is waiting at your unit"
                    setSound(soundUri(ctx, shortSound(n)), infoAttrs)
                    enableVibration(true)
                    vibrationPattern = longArrayOf(0, 200)
                    lockscreenVisibility = Notification.VISIBILITY_PUBLIC
                },
            )
        }
        nm.createNotificationChannels(perUnit + listOf(
            channel(CH_APPROVED, "Approved alerts", "Full-screen green alert when the admin approves", R.raw.gate_ok, longArrayOf(0, 300, 150, 300)),
            channel(CH_REJECTED, "Rejected alerts", "Full-screen red alert when the admin rejects", R.raw.gate_no, longArrayOf(0, 800, 300, 800, 300, 800)),
        ))
    }

    fun cancel(ctx: Context, id: Int) {
        ctx.getSystemService(NotificationManager::class.java).cancel(id)
    }

    fun handle(ctx: Context, payload: Map<String, String>) {
        val kind = payload["kind"] ?: return
        val id = if (kind == "test") TEST_ID else payload["entryId"]?.toIntOrNull() ?: return
        if (kind == "closed") {
            // another admin already decided – stop ringing here
            cancel(ctx, id)
            AlertActivity.closeIfShowing(id, payload["by"])
            return
        }
        if (kind == "info") { showInfo(ctx, payload); return }
        if (MainActivity.isInForeground && kind != "test") {
            // app is open on screen: the app itself shows the big popup; we add the sound
            playOnce(ctx, when (kind) { "approved" -> R.raw.gate_ok; "rejected" -> R.raw.gate_no; "test" -> R.raw.gate_ok; else -> fullSound(soundNo(payload["sound"])) })
            MainActivity.nudge()
            return
        }
        val isRequest = kind == "request" || kind == "test"
        val alertIntent = Intent(ctx, AlertActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            for ((k, v) in payload) putExtra(k, v)
            putExtra("notifId", id)
        }
        val fullScreen = PendingIntent.getActivity(
            ctx, id, alertIntent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val b = Notification.Builder(ctx, when (kind) { "approved" -> CH_APPROVED; "rejected" -> CH_REJECTED; else -> requestChannel(soundNo(payload["sound"])) })
            .setSmallIcon(R.drawable.ic_stat_logo)
            .setColor(if (kind == "rejected") 0xFFDC2626.toInt() else if (kind == "approved") 0xFF16A34A.toInt() else 0xFFC8102E.toInt())
            .setContentTitle(payload["title"] ?: "Well Worth Gatekeeper")
            .setContentText(payload["body"] ?: "")
            .setStyle(Notification.BigTextStyle().bigText(payload["body"] ?: ""))
            .setCategory(if (isRequest) Notification.CATEGORY_CALL else Notification.CATEGORY_ALARM)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setFullScreenIntent(fullScreen, true)
            .setContentIntent(fullScreen)
            .setAutoCancel(true)
            .setShowWhen(true)
        if (kind == "request") {
            b.addAction(action(ctx, id, "REJECTED", "✖ Reject"))
            b.addAction(action(ctx, id, "APPROVED", "✔ Approve"))
        }
        val n = b.build()
        if (kind == "request") n.flags = n.flags or Notification.FLAG_INSISTENT // keeps ringing until handled
        try {
            ctx.getSystemService(NotificationManager::class.java).notify(id, n)
        } catch (e: SecurityException) {
            Log.w(TAG, "notification permission missing", e)
        }
        // With "Display over other apps" allowed, open the big screen right away, even while the phone is in use
        if (Settings.canDrawOverlays(ctx)) {
            try { ctx.startActivity(alertIntent) } catch (e: Exception) { Log.w(TAG, "could not open alert", e) }
        }
    }

    /** Small heads-up notification (e.g. "🚪 OUT – Unit 1: Suresh went out"). Tapping opens the app. */
    private fun showInfo(ctx: Context, payload: Map<String, String>) {
        if (MainActivity.isInForeground) { playOnce(ctx, shortSound(soundNo(payload["sound"]))); MainActivity.nudge(); return } // the open app shows its own notice
        val entryId = payload["entryId"]?.toIntOrNull() ?: 0
        val open = PendingIntent.getActivity(
            ctx, 3_000_000 + entryId,
            Intent(ctx, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP).putExtra("entryId", entryId),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val n = Notification.Builder(ctx, infoChannel(soundNo(payload["sound"])))
            .setSmallIcon(R.drawable.ic_stat_logo)
            .setColor(0xFFC8102E.toInt())
            .setContentTitle(payload["title"] ?: "Well Worth Gatekeeper")
            .setContentText(payload["body"] ?: "")
            .setStyle(Notification.BigTextStyle().bigText(payload["body"] ?: ""))
            .setCategory(Notification.CATEGORY_STATUS)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setContentIntent(open)
            .setAutoCancel(true)
            .setShowWhen(true)
            .build()
        try {
            // separate id range so it never replaces a request alert
            ctx.getSystemService(NotificationManager::class.java).notify(payload["tag"] ?: "info", 3_000_000 + entryId, n)
        } catch (e: SecurityException) { Log.w(TAG, "notification permission missing", e) }
    }

    fun playOnce(ctx: Context, raw: Int) {
        try {
            MediaPlayer().apply {
                setAudioAttributes(AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_ALARM)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build())
                setDataSource(ctx, soundUri(ctx, raw))
                setOnCompletionListener { it.release() }
                prepare()
                start()
            }
        } catch (e: Exception) { Log.w(TAG, "sound failed", e) }
    }

    private fun action(ctx: Context, id: Int, decision: String, label: String): Notification.Action {
        val i = Intent(ctx, DecisionReceiver::class.java)
            .putExtra("entryId", id)
            .putExtra("decision", decision)
        val pi = PendingIntent.getBroadcast(
            ctx, id * 2 + if (decision == "APPROVED") 1 else 0, i,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        return Notification.Action.Builder(Icon.createWithResource(ctx, R.drawable.ic_stat_logo), label, pi).build()
    }
}

/** Approve / Reject buttons directly on the notification. */
class DecisionReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        Prefs.init(ctx)
        val id = intent.getIntExtra("entryId", 0)
        val decision = intent.getStringExtra("decision") ?: return
        val pending = goAsync()
        Api.io.execute {
            try {
                val r = Api.request("POST", "/api/entries/$id/decision", JSONObject().put("decision", decision).toString())
                val msg = when {
                    r.ok -> if (decision == "APPROVED") "✔ Approved – guard notified" else "✖ Rejected – guard notified"
                    else -> r.error()
                }
                Alerts.cancel(ctx, id)
                AlertActivity.closeIfShowing(id, null)
                Handler(Looper.getMainLooper()).post { Toast.makeText(ctx, msg, Toast.LENGTH_LONG).show() }
            } finally {
                pending.finish()
            }
        }
    }
}
