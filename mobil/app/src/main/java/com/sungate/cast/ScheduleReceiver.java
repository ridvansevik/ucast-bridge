package com.sungate.cast;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.PowerManager;

import org.json.JSONObject;

/** Zamanlı işi çalıştırır; telefon yeniden başlayınca / saat değişince alarmları yeniden kurar. */
public class ScheduleReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context c, Intent intent) {
        String a = intent.getAction();
        if (!Scheduler.ACTION_FIRE.equals(a)) { Scheduler.reschedule(c); return; } // açılış, güncelleme, saat ayarı
        final int id = intent.getIntExtra("id", 0);
        final JSONObject job = Scheduler.find(c, id);
        if (job == null) return;
        final PendingResult pr = goAsync();
        final Context app = c.getApplicationContext();
        new Thread(() -> {
            PowerManager.WakeLock wake = ((PowerManager) app.getSystemService(Context.POWER_SERVICE)).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "sungate:schedule");
            WifiManager.WifiLock wifi = ((WifiManager) app.getSystemService(Context.WIFI_SERVICE)).createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "sungate:schedule");
            String result;
            try {
                wake.acquire(20_000);
                wifi.acquire();
                result = run(app, job);
            } catch (Exception e) {
                result = "Çalıştırılamadı: " + e.getMessage();
            } finally {
                if (wifi.isHeld()) wifi.release();
                if (wake.isHeld()) wake.release();
                Scheduler.disableOnce(app, id);
                Scheduler.reschedule(app);
            }
            notify(app, id, result);
            pr.finish();
        }).start();
    }

    /** İşi yap: Wi-Fi uykudan yeni uyanıyor olabilir; komut birkaç kez denenir (UDP teslim garantisi vermez) */
    private static String run(Context c, JSONObject job) throws Exception {
        String action = job.optString("action");
        String tv = "";
        for (int i = 0; i < 8 && (tv.isEmpty() || TvLink.localIp(tv) == null); i++) { // Wi-Fi bağlanana kadar en fazla ~8 sn
            tv = TvLink.resolveTv(c);
            if (tv.isEmpty()) return "TV seçilmemiş";
            if (TvLink.localIp(tv) == null) Thread.sleep(1000);
        }
        if (TvLink.localIp(tv) == null) return "Telefon Wi-Fi'ye bağlı değildi";
        String payload, label;
        switch (action) {
            case "channel": {
                String url = job.optString("url"), name = job.optString("name", "Kanal");
                if (url.length() > 700) {
                    MediaServer ms = MediaServer.get(c);
                    url = "http://" + TvLink.localIp(tv) + ":" + ms.port() + ms.registerDown(url);
                    payload = Ucast.payload(url, name, "video", "down");
                } else payload = Ucast.payload(url, name, "video", "play");
                label = name + " açıldı";
                break;
            }
            case "power": payload = Ucast.payload(Ucast.KEYS.get("power"), "", "key", "post"); label = "TV'ye güç komutu gönderildi"; break;
            default: payload = Ucast.payload(Ucast.KEYS.get("stop"), "", "key", "post"); label = "Oynatma durduruldu"; break;
        }
        // Güç tuşu aç/kapa yaptığı için bir kez; kanal ve durdur iki kez (ilk paket Wi-Fi uyanırken kaybolabilir)
        int times = "power".equals(action) ? 1 : 2;
        for (int i = 0; i < times; i++) {
            TvLink.send(tv, payload, null);
            Thread.sleep(1500);
        }
        return label;
    }

    private static void notify(Context c, int id, String text) {
        try {
            NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
            if (Build.VERSION.SDK_INT >= 26) nm.createNotificationChannel(new NotificationChannel("sungate_sched", "Zamanlı işler", NotificationManager.IMPORTANCE_LOW));
            PendingIntent open = PendingIntent.getActivity(c, 40, new Intent(c, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
            Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(c, "sungate_sched") : new Notification.Builder(c);
            nm.notify(1000 + (id % 1000), b.setSmallIcon(android.R.drawable.ic_lock_idle_alarm)
                .setContentTitle("SunGate zamanlı iş").setContentText(text).setContentIntent(open).setAutoCancel(true).build());
        } catch (Exception ignored) { }
    }
}
