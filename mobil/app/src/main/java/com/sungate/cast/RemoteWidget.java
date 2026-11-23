package com.sungate.cast;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.widget.RemoteViews;
import android.widget.Toast;

/** Ana ekran widget'ı: uygulamayı açmadan TV'ye tuş gönderir. */
public class RemoteWidget extends AppWidgetProvider {
    static final String ACTION = "com.sungate.cast.WIDGET_KEY";
    private static final int[] IDS = { R.id.w_power, R.id.w_mute, R.id.w_chup, R.id.w_volup, R.id.w_pp, R.id.w_chdown, R.id.w_voldown };
    private static final String[] CMDS = { "power", "mute", "channel_up", "volume_up", "playpause", "channel_down", "volume_down" };

    @Override public void onUpdate(Context c, AppWidgetManager m, int[] ids) {
        RemoteViews v = new RemoteViews(c.getPackageName(), R.layout.widget_remote);
        for (int i = 0; i < IDS.length; i++) {
            Intent in = new Intent(c, RemoteWidget.class).setAction(ACTION).putExtra("cmd", CMDS[i]);
            v.setOnClickPendingIntent(IDS[i], PendingIntent.getBroadcast(c, 100 + i, in, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT));
        }
        Intent open = new Intent(c, MainActivity.class).setAction("com.sungate.cast.OPEN").putExtra("view", "remote");
        v.setOnClickPendingIntent(R.id.w_open, PendingIntent.getActivity(c, 120, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT));
        m.updateAppWidget(ids, v);
    }

    @Override public void onReceive(Context c, Intent i) {
        super.onReceive(c, i);
        if (!ACTION.equals(i.getAction())) return;
        String cmd = i.getStringExtra("cmd");
        if (cmd == null) return;
        String tv = TvLink.resolveTv(c);
        if (tv.isEmpty()) { Toast.makeText(c, "Önce SunGate'te TV seçin", Toast.LENGTH_SHORT).show(); return; }
        if ("playpause".equals(cmd)) {
            SharedPreferences p = c.getSharedPreferences("sungate", Context.MODE_PRIVATE);
            boolean playing = p.getBoolean("wPlaying", true);
            cmd = playing ? "pause" : "play";
            p.edit().putBoolean("wPlaying", !playing).apply();
        }
        // Çalma listesi sürüyorsa süre hesabı da bilsin
        if (StreamService.controlQueue(cmd)) return;
        String path = Ucast.KEYS.get(cmd);
        if (path == null) return;
        final PendingResult pr = goAsync(); // gönderim bitene kadar süreç kapanmasın
        TvLink.send(tv, Ucast.payload(path, "", "key", "post"), err -> pr.finish());
        try {
            Vibrator vib = c.getSystemService(Vibrator.class);
            if (vib != null) { if (android.os.Build.VERSION.SDK_INT >= 26) vib.vibrate(VibrationEffect.createOneShot(10, VibrationEffect.DEFAULT_AMPLITUDE)); else vib.vibrate(10); }
        } catch (Exception ignored) { }
    }
}
