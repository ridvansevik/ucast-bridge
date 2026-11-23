package com.sungate.cast;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.graphics.drawable.Icon;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/**
 * Ön plan hizmeti (bildirimde görünür). Üç işi var:
 *  1) Telefondaki dosya TV'de oynarken uygulama arka plana alınsa / ekran kapansa da yayın sürsün
 *     (Wi-Fi ve işlemci kilidi). TV 10 dk boyunca dosya okumazsa kilitler bırakılır (pil).
 *  2) Fotoğraf slayt gösterisi (ekran kapalıyken de döner).
 *  3) "Bildirimde kumanda": kilit ekranından ve bildirimden ses / oynat-duraklat / kanal.
 */
public class StreamService extends Service {
    static final String CH = "sungate_stream";
    static final String ACTION_STOP = "com.sungate.cast.STOP";
    static final String ACTION_KEY = "com.sungate.cast.KEY";
    static final String ACTION_REFRESH = "com.sungate.cast.REFRESH";
    private static final long IDLE_MS = 10 * 60 * 1000L;

    private static StreamService running;
    /** Telefon şu an TV'ye dosya sunuyor mu (kilitler tutuluyor mu) */
    static volatile boolean streaming = false;
    static volatile String streamTitle = null;
    private static boolean playing = true;

    private PowerManager.WakeLock wake;
    private WifiManager.WifiLock wifi;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Runnable idleCheck = this::checkIdle;

    // ── Uyku zamanlayıcısı: süre dolunca TV'de oynatmayı durdur (isteğe bağlı TV'yi kapat) ──
    static volatile long sleepAt = 0;
    static volatile boolean sleepPower = false;
    private final Runnable sleepTick = this::fireSleep;

    /** minutes <= 0 → iptal */
    static void setSleep(Context c, int minutes, boolean power) {
        sleepAt = minutes > 0 ? System.currentTimeMillis() + minutes * 60000L : 0;
        sleepPower = power;
        StreamService s = running;
        if (s != null) s.refresh();
        else if (sleepAt > 0) launch(c);
    }

    private void fireSleep() {
        if (sleepAt == 0) return;
        long left = sleepAt - System.currentTimeMillis();
        if (left > 1000) { handler.postDelayed(sleepTick, Math.min(left, 60000)); refresh(); return; }
        sleepAt = 0;
        String tv = TvLink.resolveTv(this);
        if (!tv.isEmpty()) {
            TvLink.send(tv, Ucast.payload(Ucast.KEYS.get("stop"), "", "key", "post"), null);
            if (sleepPower) handler.postDelayed(() -> TvLink.send(tv, Ucast.payload(Ucast.KEYS.get("power"), "", "key", "post"), null), 1500);
        }
        streaming = false; streamTitle = null;
        stopSlides(); stopQueue();
        handler.postDelayed(this::refresh, 2500);
    }

    // ── Çalma listesi: telefondan seçilen birden fazla video / müzik sırayla ──
    // Bir sonrakine geçiş: dosyanın süresi doldu VE TV birkaç saniyedir telefondan okumuyor.
    // (TV duraklatılınca bağlantıyı açık tutar, okuma "sürüyor" sayılır; erken geçiş olmaz.)
    static final List<MediaServer.Item> queue = Collections.synchronizedList(new ArrayList<>());
    static volatile int qIndex = 0;
    static volatile boolean qLoop = false;
    static volatile long qDurMs = 0, qStartedAt = 0, qPausedAt = 0, qPausedTotal = 0;
    static String qTv = null;
    private static volatile boolean queueStartPending = false;
    private final Runnable queueTick = this::checkQueue;

    static void startQueue(Context c, List<MediaServer.Item> items, String tvIp, boolean loop) {
        slides.clear();
        queue.clear(); queue.addAll(items);
        qIndex = 0; qLoop = loop; qTv = tvIp;
        streaming = true; streamTitle = items.get(0).name;
        StreamService s = running;
        if (s != null) s.playQueue(0); else { queueStartPending = true; launch(c); }
    }

    /** next | prev | stop | pause | play — TV'ye giden tuşlarla da çağrılır */
    static boolean controlQueue(String action) {
        StreamService s = running;
        if (s == null || queue.isEmpty()) return false;
        if (action.startsWith("goto:")) {
            try { s.playQueue(Integer.parseInt(action.substring(5))); return true; } catch (NumberFormatException e) { return false; }
        }
        switch (action) {
            case "next": s.playQueue(qIndex + 1 >= queue.size() ? 0 : qIndex + 1); return true;
            case "prev": s.playQueue(Math.max(0, qIndex - 1)); return true;
            case "stop": s.stopQueue(); streaming = false; streamTitle = null; s.refresh(); return false; // TV'ye de "durdur" gitsin
            case "pause": if (qPausedAt == 0) qPausedAt = System.currentTimeMillis(); return false;
            case "play": if (qPausedAt > 0) { qPausedTotal += System.currentTimeMillis() - qPausedAt; qPausedAt = 0; } return false;
            default: return false;
        }
    }

    void stopQueue() { queue.clear(); handler.removeCallbacks(queueTick); }

    private void playQueue(int i) {
        if (queue.isEmpty()) return;
        qIndex = Math.max(0, Math.min(i, queue.size() - 1));
        MediaServer.Item it = queue.get(qIndex);
        String local = TvLink.localIp(qTv);
        if (local == null) { stopQueue(); refresh(); return; }
        String url = "http://" + local + ":" + MediaServer.get(this).port() + "/m/" + it.token;
        String type = it.mime != null && it.mime.startsWith("audio/") ? "music" : "video";
        TvLink.send(qTv, Ucast.payload(url, it.name, type, "play"), null);
        streaming = true; streamTitle = it.name; playing = true;
        qStartedAt = System.currentTimeMillis(); qPausedAt = 0; qPausedTotal = 0; qDurMs = 0;
        final MediaServer.Item cur = it;
        new Thread(() -> { long d = durationOf(cur); if (queue.size() > qIndex && queue.get(qIndex) == cur) qDurMs = d; }).start();
        handler.removeCallbacks(queueTick);
        handler.postDelayed(queueTick, 5000);
        refresh();
    }

    private long durationOf(MediaServer.Item it) {
        android.media.MediaMetadataRetriever r = new android.media.MediaMetadataRetriever();
        try {
            r.setDataSource(this, it.uri);
            String d = r.extractMetadata(android.media.MediaMetadataRetriever.METADATA_KEY_DURATION);
            return d == null ? 0 : Long.parseLong(d);
        } catch (Exception e) { return 0; }
        finally { try { r.release(); } catch (Exception ignored) { } }
    }

    private void checkQueue() {
        if (queue.isEmpty()) return;
        long now = System.currentTimeMillis();
        long played = now - qStartedAt - qPausedTotal - (qPausedAt > 0 ? now - qPausedAt : 0);
        long idle = MediaServer.get(this).idleMillis();
        boolean done = qDurMs > 0 ? (played >= qDurMs + 2000 && idle >= 4000)
                                  : (played >= 30000 && idle >= 20000); // süre okunamadıysa: uzun sessizlik
        if (done) {
            if (qIndex + 1 < queue.size()) { playQueue(qIndex + 1); return; }
            if (qLoop) { playQueue(0); return; }
            stopQueue(); refresh(); return;
        }
        handler.postDelayed(queueTick, 3000);
    }

    // ── Slayt gösterisi durumu ──
    static final List<MediaServer.Item> slides = Collections.synchronizedList(new ArrayList<>());
    static int slideIndex = 0, slideSeconds = 8;
    static boolean slideLoop = true, slidePaused = false;
    static String slideTv = null;
    /** Slayt gösterisi hizmet ayağa kalkınca başlasın (başlatma ile hizmetin açılışı arasında yarış olmasın) */
    private static volatile boolean slideStartPending = false;
    private final Runnable slideTick = this::nextSlide;

    static SharedPreferences prefs(Context c) { return c.getSharedPreferences("sungate", MODE_PRIVATE); }

    static boolean remoteEnabled(Context c) { return prefs(c).getBoolean("notifRemote", false); }

    /** Telefondan TV'ye dosya sunmaya başla */
    public static void startStreaming(Context c, String title) {
        streaming = true;
        streamTitle = title;
        launch(c);
    }

    /** Bildirim kumandasını aç/kapat */
    public static void setRemote(Context c, boolean on) {
        prefs(c).edit().putBoolean("notifRemote", on).apply();
        if (on || streaming || !slides.isEmpty()) launch(c);
        else c.stopService(new Intent(c, StreamService.class));
    }

    private static void launch(Context c) {
        Intent i = new Intent(c, StreamService.class).setAction(ACTION_REFRESH);
        if (Build.VERSION.SDK_INT >= 26) c.startForegroundService(i); else c.startService(i);
    }

    /** "Yayını bitir": kilitleri bırak; bildirim kumandası açıksa hizmet onunla kalır */
    public static void stopStreaming(Context c) {
        streaming = false;
        streamTitle = null;
        controlSlides("stop");
        StreamService s = running;
        if (s != null) { s.stopQueue(); s.refresh(); }
    }

    public static boolean isStreaming() { return streaming || !slides.isEmpty() || !queue.isEmpty(); }

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        running = this;
        String action = intent != null ? intent.getAction() : null;
        if (ACTION_STOP.equals(action)) {
            // Bildirimdeki "Kapat": yayını bitir ve bildirim kumandasını kapat
            streaming = false; streamTitle = null; sleepAt = 0;
            stopSlides(); stopQueue();
            prefs(this).edit().putBoolean("notifRemote", false).apply();
            stopForegroundCompat();
            stopSelf();
            return START_NOT_STICKY;
        }
        if (ACTION_KEY.equals(action) && intent.getStringExtra("cmd") != null) {
            String cmd = intent.getStringExtra("cmd");
            if ("playpause".equals(cmd)) { cmd = playing ? "pause" : "play"; playing = !playing; }
            if (controlQueue("previous".equals(cmd) ? "prev" : cmd)) { refresh(); return START_NOT_STICKY; }
            String tv = TvLink.resolveTv(this);
            String path = Ucast.KEYS.get(cmd);
            if (!tv.isEmpty() && path != null) TvLink.send(tv, Ucast.payload(path, "", "key", "post"), null);
        }
        refresh();
        if (slideStartPending) { slideStartPending = false; showSlide(0); }
        if (queueStartPending) { queueStartPending = false; playQueue(0); }
        return START_NOT_STICKY;
    }

    /** Bildirimi ve kilitleri duruma göre günceller; yapacak iş kalmadıysa kapanır */
    void refresh() {
        boolean slidesOn = !slides.isEmpty();
        boolean sleeping = sleepAt > 0;
        // Uyku zamanlayıcısı da kilit ister: telefon uyursa süre dolduğunda komut gidemez
        boolean needLocks = streaming || slidesOn || sleeping;
        boolean remote = remoteEnabled(this);
        if (!needLocks && !remote) { releaseLocks(); stopForegroundCompat(); stopSelf(); return; }

        String text = slidesOn ? "Slayt gösterisi: " + slides.size() + " fotoğraf"
 
            : !queue.isEmpty() ? "Çalma listesi " + (qIndex + 1) + "/" + queue.size() + ": " + (streamTitle == null ? "" : streamTitle)
            : streaming ? "TV'de: " + (streamTitle == null ? "telefondaki dosya" : streamTitle)
 
            : sleeping ? "Uyku zamanlayıcısı açık"
            : "Kumanda hazır" + (prefs(this).getString("tvIp", "").isEmpty() ? " (TV seçilmedi)" : "");
        if (sleeping) text += " · ⏾ " + Math.max(1, (sleepAt - System.currentTimeMillis() + 59999) / 60000) + " dk sonra " + (sleepPower ? "TV kapanacak" : "duracak");
        startForegroundCompat(buildNotification(text));
        handler.removeCallbacks(sleepTick);
        if (sleeping) handler.postDelayed(sleepTick, Math.max(1000, Math.min(sleepAt - System.currentTimeMillis(), 60000)));
        if (needLocks) acquireLocks(); else releaseLocks();
        handler.removeCallbacks(idleCheck);
        if (streaming && !slidesOn) handler.postDelayed(idleCheck, 60000);
    }

    private void checkIdle() {
        // TV 10 dk boyunca telefondan hiçbir şey okumadıysa film bitmiş / kapatılmıştır
        if (streaming && slides.isEmpty() && queue.isEmpty() && MediaServer.get(this).idleMillis() > IDLE_MS) {
            streaming = false; streamTitle = null;
            refresh();
            return;
        }
        if (streaming) handler.postDelayed(idleCheck, 60000);
    }

    private Notification buildNotification(String text) {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26) nm.createNotificationChannel(new NotificationChannel(CH, "TV kumandası ve yayın", NotificationManager.IMPORTANCE_LOW));
        PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, CH) : new Notification.Builder(this);
        b.setSmallIcon(android.R.drawable.ic_media_play)
            .setContentTitle("SunGate")
            .setContentText(text)
            .setContentIntent(open)
            .setOngoing(true)
            .setVisibility(Notification.VISIBILITY_PUBLIC); // kilit ekranında da görünsün
        if (!queue.isEmpty() && !remoteEnabled(this)) {
            b.addAction(action("previous", "Önceki", android.R.drawable.ic_media_previous, 14));
            b.addAction(action("next", "Sonraki", android.R.drawable.ic_media_next, 15));
        }
        if (remoteEnabled(this)) {
            b.addAction(action("volume_down", "Ses −", android.R.drawable.ic_media_previous, 10));
            b.addAction(action("playpause", "Oynat/Duraklat", android.R.drawable.ic_media_pause, 11));
            b.addAction(action("volume_up", "Ses +", android.R.drawable.ic_media_next, 12));
            if (!queue.isEmpty()) b.addAction(action("next", "Sonraki", android.R.drawable.ic_media_ff, 15));
            else b.addAction(action("channel_up", "Kanal +", android.R.drawable.arrow_up_float, 13));
            b.setStyle(new Notification.MediaStyle().setShowActionsInCompactView(0, 1, 2));
        }
        PendingIntent stop = PendingIntent.getService(this, 1, new Intent(this, StreamService.class).setAction(ACTION_STOP), PendingIntent.FLAG_IMMUTABLE);
        b.addAction(new Notification.Action.Builder(Icon.createWithResource(this, android.R.drawable.ic_menu_close_clear_cancel), "Kapat", stop).build());
        return b.build();
    }

    private Notification.Action action(String cmd, String label, int icon, int req) {
        PendingIntent pi = PendingIntent.getService(this, req,
            new Intent(this, StreamService.class).setAction(ACTION_KEY).putExtra("cmd", cmd),
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        return new Notification.Action.Builder(Icon.createWithResource(this, icon), label, pi).build();
    }

    private void startForegroundCompat(Notification n) {
        if (Build.VERSION.SDK_INT >= 29) startForeground(7, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
        else startForeground(7, n);
    }

    private void stopForegroundCompat() {
        if (Build.VERSION.SDK_INT >= 24) stopForeground(STOP_FOREGROUND_REMOVE); else stopForeground(true);
    }

    private void acquireLocks() {
        if (wake == null) {
            wake = ((PowerManager) getSystemService(POWER_SERVICE)).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "sungate:stream");
            wake.setReferenceCounted(false);
        }
        if (!wake.isHeld()) wake.acquire(6 * 3600 * 1000L); // en fazla 6 saat (unutulursa pil bitmesin)
        if (wifi == null) {
            WifiManager wm = (WifiManager) getApplicationContext().getSystemService(WIFI_SERVICE);
            wifi = wm.createWifiLock(Build.VERSION.SDK_INT >= 29 ? WifiManager.WIFI_MODE_FULL_LOW_LATENCY : WifiManager.WIFI_MODE_FULL_HIGH_PERF, "sungate:stream");
            wifi.setReferenceCounted(false);
        }
        if (!wifi.isHeld()) wifi.acquire();
    }

    private void releaseLocks() {
        if (wake != null && wake.isHeld()) wake.release();
        if (wifi != null && wifi.isHeld()) wifi.release();
    }

    @Override
    public void onDestroy() {
        running = null;
        handler.removeCallbacks(slideTick);
        handler.removeCallbacks(idleCheck);
        handler.removeCallbacks(sleepTick);
        handler.removeCallbacks(queueTick);
        releaseLocks();
        super.onDestroy();
    }

    // ── Slayt gösterisi ──
    static void startSlides(Context c, List<MediaServer.Item> items, String tvIp, int seconds, boolean loop) {
        queue.clear();
        slides.clear();
        slides.addAll(items);
        slideIndex = 0; slideSeconds = Math.max(3, Math.min(300, seconds)); slideLoop = loop; slidePaused = false; slideTv = tvIp;
        streaming = false;
        StreamService s = running;
        if (s != null) { s.refresh(); s.showSlide(0); }
        else { slideStartPending = true; launch(c); }
    }

    static void controlSlides(String action) {
        StreamService s = running;
        if (s == null || slides.isEmpty()) return;
        switch (action) {
            case "next": s.showSlide((slideIndex + 1) % slides.size()); break;
            case "prev": s.showSlide((slideIndex - 1 + slides.size()) % slides.size()); break;
            case "pause": slidePaused = true; s.handler.removeCallbacks(s.slideTick); break;
            case "resume": slidePaused = false; s.schedule(); break;
            case "stop": s.stopSlides(); s.refresh(); break;
        }
    }

    void stopSlides() { slides.clear(); handler.removeCallbacks(slideTick); }

    private void showSlide(int i) {
        if (slides.isEmpty()) return;
        slideIndex = Math.max(0, Math.min(i, slides.size() - 1));
        MediaServer.Item it = slides.get(slideIndex);
        String local = TvLink.localIp(slideTv);
        if (local != null) {
            String url = "http://" + local + ":" + MediaServer.get(this).port() + "/m/" + it.token;
            TvLink.send(slideTv, Ucast.payload(url, it.name, "imag", "play"), null);
            // Sıradaki fotoğrafı şimdiden küçült: geçiş beklemesiz olsun
            if (slides.size() > 1) MediaServer.get(this).prefetch(slides.get((slideIndex + 1) % slides.size()));
        }
        schedule();
    }

    private void schedule() {
        handler.removeCallbacks(slideTick);
        if (slides.isEmpty() || slidePaused) return;
        handler.postDelayed(slideTick, slideSeconds * 1000L);
    }

    private void nextSlide() {
        if (slides.isEmpty()) return;
        int n = slideIndex + 1;
        if (n >= slides.size()) {
            if (!slideLoop) { stopSlides(); refresh(); return; }
            n = 0;
        }
        showSlide(n);
    }
}
