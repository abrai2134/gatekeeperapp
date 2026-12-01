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
    // Sounds: each unit has its own (1-6). The channels are silent – Ringer plays sound / vibration
    // according to the phone's "Alert sound mode" (ring / follow phone / vibrate / silent).
    val SOUND_NAMES = arrayOf("Siren", "Rising", "Ding-dong", "Fast beep", "Horn", "Trill")
    private val FULL = intArrayOf(R.raw.ww_s1, R.raw.ww_s2, R.raw.ww_s3, R.raw.ww_s4, R.raw.ww_s5, R.raw.ww_s6)
    private val SHORT = intArrayOf(R.raw.ww_s1_short, R.raw.ww_s2_short, R.raw.ww_s3_short, R.raw.ww_s4_short, R.raw.ww_s5_short, R.raw.ww_s6_short)
    fun soundNo(v: String?): Int = (v?.toIntOrNull() ?: 1).coerceIn(1, 6)
    fun fullSound(n: Int) = FULL[n - 1]
    fun shortSound(n: Int) = SHORT[n - 1]
    const val CH_REQUEST = "ww_requests_v3"
    const val CH_RESULT = "ww_results_v3"
    const val CH_INFO = "ww_info_v3"
    const val TEST_ID = 999_999

    fun soundUri(ctx: Context, raw: Int): Uri = Uri.parse("android.resource://${ctx.packageName}/$raw")

    fun createChannels(ctx: Context) {
        val nm = ctx.getSystemService(NotificationManager::class.java)
        val old = mutableListOf("gate_requests", "gate_results", "gate_requests_v2", "gate_info_v1", "gate_approved_v2", "gate_rejected_v2")
        for (n in 1..6) { old += "gate_req_s$n"; old += "gate_info_s$n" }
        old.forEach { nm.deleteNotificationChannel(it) }
        fun silent(id: String, name: String, desc: String) =
            NotificationChannel(id, name, NotificationManager.IMPORTANCE_HIGH).apply {
                description = desc
                setSound(null, null)          // sound + vibration come from Ringer (follows Alert sound mode)
                enableVibration(false)
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
                setBypassDnd(true)
            }
        nm.createNotificationChannels(listOf(
            silent(CH_REQUEST, "Entry requests", "Full-screen alert when someone is waiting at the gate"),
            silent(CH_RESULT, "Approve / reject results", "Full-screen green / red alert for the guard"),
            silent(CH_INFO, "IN / OUT updates", "Small pop-up when someone is marked OUT or a request is waiting at your unit"),
        ))
    }

    private fun stopIntent(ctx: Context, id: Int): PendingIntent = PendingIntent.getBroadcast(
        ctx, 4_000_000 + id, Intent(ctx, StopRingReceiver::class.java), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)

    fun cancel(ctx: Context, id: Int) {
        ctx.getSystemService(NotificationManager::class.java).cancel(id)
    }

    fun handle(ctx: Context, payload: Map<String, String>) {
        val kind = payload["kind"] ?: return
        val id = if (kind == "test") TEST_ID else payload["entryId"]?.toIntOrNull() ?: return
        if (kind == "closed") {
            // another admin already decided – stop ringing here
            cancel(ctx, id)
            Ringer.stop()
            AlertActivity.closeIfShowing(id, payload["by"])
            return
        }
        if (kind == "info") { showInfo(ctx, payload); return }
        if (MainActivity.isInForeground && kind != "test") {
            // app is open on screen: the app itself shows the big popup; we add the sound
            when (kind) {
                "approved" -> Ringer.start(ctx, R.raw.gate_ok, false, Ringer.VIB_RESULT)
                "rejected" -> Ringer.start(ctx, R.raw.gate_no, false, Ringer.VIB_REJECT)
                else -> Ringer.start(ctx, fullSound(soundNo(payload["sound"])), false, Ringer.VIB_REQUEST)
            }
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
        val b = Notification.Builder(ctx, if (isRequest) CH_REQUEST else CH_RESULT)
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
            .setDeleteIntent(stopIntent(ctx, id))
        if (kind == "request") {
            b.addAction(action(ctx, id, "REJECTED", "✖ Reject"))
            b.addAction(action(ctx, id, "APPROVED", "✔ Approve"))
        }
        val n = b.build()
        // sound / vibration according to this phone's Alert sound mode (keeps ringing for requests until handled)
        when (kind) {
            "request" -> Ringer.start(ctx, fullSound(soundNo(payload["sound"])), true, Ringer.VIB_REQUEST)
            "approved" -> Ringer.start(ctx, R.raw.gate_ok, false, Ringer.VIB_RESULT)
            "rejected" -> Ringer.start(ctx, R.raw.gate_no, false, Ringer.VIB_REJECT)
            else -> Ringer.start(ctx, R.raw.gate_ok, false, Ringer.VIB_RESULT)
        }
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
        Ringer.start(ctx, shortSound(soundNo(payload["sound"])), false, Ringer.VIB_INFO)
        if (MainActivity.isInForeground) { MainActivity.nudge(); return } // the open app shows its own notice
        val entryId = payload["entryId"]?.toIntOrNull() ?: 0
        val open = PendingIntent.getActivity(
            ctx, 3_000_000 + entryId,
            Intent(ctx, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP).putExtra("entryId", entryId),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val n = Notification.Builder(ctx, CH_INFO)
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
                Ringer.stop()
                AlertActivity.closeIfShowing(id, null)
                Handler(Looper.getMainLooper()).post { Toast.makeText(ctx, msg, Toast.LENGTH_LONG).show() }
            } finally {
                pending.finish()
            }
        }
    }
}
