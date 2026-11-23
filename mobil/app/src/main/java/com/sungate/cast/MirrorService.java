package com.sungate.cast;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.graphics.drawable.Icon;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.AudioFormat;
import android.media.AudioPlaybackCaptureConfiguration;
import android.media.AudioRecord;
import android.media.AudioAttributes;
import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaFormat;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.view.Surface;

import java.nio.ByteBuffer;

/**
 * Telefon ekranını (ve isteğe bağlı sesini) TV'ye yansıtır.
 * Ekran → VirtualDisplay → H.264 kodlayıcı → MPEG-TS → telefonun kendi HTTP sunucusu → TV.
 * Görüntü 1280×720 sabit: dikey ekran ortalanıp yanlara siyah bant eklenir (Android kendisi yapar);
 * telefon yan çevrilince (video, oyun) tüm ekranı doldurur. TV H.264 8 bit / 720p'yi rahat açar.
 * Ses: Android 10+ "oynatma yakalama" (uygulamaların sesi; mikrofon değil). AAC 128 kbps.
 */
public class MirrorService extends Service {
    static final String ACTION_START = "com.sungate.cast.MIRROR_START";
    static final String ACTION_STOP = "com.sungate.cast.MIRROR_STOP";
    static final String ACTION_RESEND = "com.sungate.cast.MIRROR_RESEND";
    static final String CH = "sungate_mirror";
    static final int W = 1280, H = 720;

    static volatile boolean active = false;
    static volatile boolean withAudio = false;
    static volatile String error = null;
    static volatile long startedAt = 0;

    private MediaProjection projection;
    private VirtualDisplay display;
    private MediaCodec venc, aenc;
    private AudioRecord rec;
    private Thread vThread, aThread, aInThread;
    private volatile boolean stopping = false;
    private long t0 = -1;               // ilk görüntü karesinin zamanı (µs); ses de buna göre hizalanır
    private byte[] config;              // SPS/PPS: her anahtar kareye eklenir
    private PowerManager.WakeLock wake;
    private WifiManager.WifiLock wifi;
    private final Handler main = new Handler(Looper.getMainLooper());
    private String tv;

    static void start(Context c, int resultCode, Intent data, boolean audio) {
        Intent i = new Intent(c, MirrorService.class).setAction(ACTION_START)
            .putExtra("code", resultCode).putExtra("data", data).putExtra("audio", audio);
        if (Build.VERSION.SDK_INT >= 26) c.startForegroundService(i); else c.startService(i);
    }

    static void stop(Context c) {
        if (active) c.startService(new Intent(c, MirrorService.class).setAction(ACTION_STOP));
    }

    /** Başka bir şey TV'ye gönderilirken: yansıtmayı TV'ye "durdur" demeden bitir */
    static void stopQuiet(Context c) {
        if (active) c.startService(new Intent(c, MirrorService.class).setAction(ACTION_STOP).putExtra("quiet", true));
    }

    @Override public IBinder onBind(Intent i) { return null; }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String a = intent == null ? null : intent.getAction();
        if (ACTION_STOP.equals(a)) { shutdown(!intent.getBooleanExtra("quiet", false)); return START_NOT_STICKY; }
        if (ACTION_RESEND.equals(a)) { if (active) { tv = TvLink.resolveTv(this); sendToTv(); } return START_NOT_STICKY; }
        if (!ACTION_START.equals(a) || active) return START_NOT_STICKY;
        // Android 14: ekran yakalama izni kullanılmadan önce ön plan hizmeti başlamış olmalı
        startFg("Ekran TV'ye yansıtılıyor…");
        error = null;
        try {
            Intent data = intent.getParcelableExtra("data");
            int code = intent.getIntExtra("code", 0);
            MediaProjectionManager mpm = (MediaProjectionManager) getSystemService(MEDIA_PROJECTION_SERVICE);
            projection = mpm.getMediaProjection(code, data);
            if (projection == null) throw new IllegalStateException("ekran izni alınamadı");
            projection.registerCallback(new MediaProjection.Callback() {
                @Override public void onStop() { main.post(() -> shutdown(true)); } // kullanıcı sistemden durdurdu
            }, main);
            tv = TvLink.resolveTv(this);
            boolean audio = intent.getBooleanExtra("audio", false) && Build.VERSION.SDK_INT >= 29
                && checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
            withAudio = audio;
            MirrorHub.start(audio);
            startVideo();
            if (audio) {
                try { startAudio(); }
                catch (Exception e) { withAudio = false; error = "Ses yakalanamadı, yalnız görüntü: " + e.getMessage(); }
            }
            active = true;
            startedAt = System.currentTimeMillis();
            locks(true);
            StreamService.controlSlides("stop");
            StreamService.controlQueue("stop");
            // İlk anahtar kare hazır olunca TV'ye "bu yayını aç" de
            main.postDelayed(this::sendToTv, 900);
            updateNotification();
        } catch (Exception e) {
            error = "Yansıtma başlatılamadı: " + (e.getMessage() == null ? e.toString() : e.getMessage());
            shutdown(false);
        }
        return START_NOT_STICKY;
    }

    private void sendToTv() {
        if (!active || tv == null || tv.isEmpty()) { if (active) error = "TV seçilmedi"; return; }
        String local = TvLink.localIp(tv);
        if (local == null) { error = "Telefon Wi-Fi ağına bağlı değil"; return; }
        String url = "http://" + local + ":" + MediaServer.get(this).port() + MirrorHub.path();
        TvLink.send(tv, Ucast.payload(url, "Telefon ekranı", "video", "play"), null);
    }

    /** TV bağlantısı koparsa (TV'de başka şey açıldıysa) yeniden göndermek için */
    static void resend(Context c) {
        Intent i = new Intent(c, MirrorService.class).setAction(ACTION_RESEND);
        if (active) c.startService(i);
    }

    private void startVideo() throws Exception {
        MediaFormat f = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, W, H);
        f.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface);
        f.setInteger(MediaFormat.KEY_BIT_RATE, 4_000_000);
        f.setInteger(MediaFormat.KEY_FRAME_RATE, 30);
        f.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1);           // sık anahtar kare: TV çabuk bağlansın
        f.setLong(MediaFormat.KEY_REPEAT_PREVIOUS_FRAME_AFTER, 66_000); // ekran durağanken de saniyede ~15 kare akışı sürsün
        venc = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC);
        try {
            MediaFormat fm = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, W, H);
            fm.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface);
            fm.setInteger(MediaFormat.KEY_BIT_RATE, 4_000_000);
            fm.setInteger(MediaFormat.KEY_FRAME_RATE, 30);
            fm.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1);
            fm.setLong(MediaFormat.KEY_REPEAT_PREVIOUS_FRAME_AFTER, 66_000);
            fm.setInteger(MediaFormat.KEY_PROFILE, MediaCodecInfo.CodecProfileLevel.AVCProfileMain);
            fm.setInteger(MediaFormat.KEY_LEVEL, MediaCodecInfo.CodecProfileLevel.AVCLevel31);
            lowLatency(fm);
            venc.configure(fm, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
        } catch (Exception e) {
            // Bazı kodlayıcılar profil seçimini kabul etmez: varsayılanla dene
            venc.reset();
            try { lowLatency(f); venc.configure(f, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE); }
            catch (Exception e2) {
                // Düşük gecikme ayarlarını da kabul etmeyen kodlayıcı: en yalın ayarla
                venc.reset();
                MediaFormat plain = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, W, H);
                plain.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface);
                plain.setInteger(MediaFormat.KEY_BIT_RATE, 4_000_000);
                plain.setInteger(MediaFormat.KEY_FRAME_RATE, 30);
                plain.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1);
                plain.setLong(MediaFormat.KEY_REPEAT_PREVIOUS_FRAME_AFTER, 66_000);
                venc.configure(plain, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
            }
        }
        Surface s = venc.createInputSurface();
        venc.start();
        int dpi = getResources().getDisplayMetrics().densityDpi;
        display = projection.createVirtualDisplay("SunGate", W, H, Math.max(160, dpi / 2),
            DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, s, null, null);
        MirrorHub.requestKeyFrame = () -> {
            try { Bundle b = new Bundle(); b.putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0); venc.setParameters(b); } catch (Exception ignored) { }
        };
        vThread = new Thread(this::drainVideo, "mirror-video");
        vThread.start();
    }

    /**
     * Kodlayıcıyı gerçek zamanlı / düşük gecikmeli çalıştır: kareleri biriktirmesin (B-kare yok,
     * gecikme 1 kare), sabit bit hızı (CBR: TV'nin tamponu düzgün dolar), gerçek zaman önceliği.
     */
    private static void lowLatency(MediaFormat f) {
        f.setInteger(MediaFormat.KEY_PRIORITY, 0);                      // gerçek zaman
        f.setInteger(MediaFormat.KEY_BITRATE_MODE, MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_CBR);
        if (Build.VERSION.SDK_INT >= 29) f.setInteger(MediaFormat.KEY_MAX_B_FRAMES, 0);
        if (Build.VERSION.SDK_INT >= 30) f.setInteger(MediaFormat.KEY_LATENCY, 1);
    }

    private void drainVideo() {
        MediaCodec.BufferInfo bi = new MediaCodec.BufferInfo();
        while (!stopping) {
            int ix;
            try { ix = venc.dequeueOutputBuffer(bi, 20_000); } catch (Exception e) { break; }
            if (ix < 0) continue;
            ByteBuffer b = venc.getOutputBuffer(ix);
            byte[] d = new byte[bi.size];
            if (b != null) { b.position(bi.offset); b.get(d, 0, bi.size); }
            venc.releaseOutputBuffer(ix, false);
            if ((bi.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0) { config = d; continue; }
            if (bi.size == 0) continue;
            boolean key = (bi.flags & MediaCodec.BUFFER_FLAG_KEY_FRAME) != 0;
            synchronized (this) { if (t0 < 0) { if (!key) continue; t0 = bi.presentationTimeUs; } }
            long pts = bi.presentationTimeUs - t0 + 1_000_000; // 1 sn pay: ses biraz önce gelirse eksiye düşmesin
            TsMuxer m = MirrorHub.muxer;
            if (m == null) break;
            byte[] chunk;
            synchronized (m) { chunk = m.video(d, pts, key, config); }
            MirrorHub.push(chunk, key);
        }
    }

    private void startAudio() throws Exception {
        if (Build.VERSION.SDK_INT < 29) return;
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) throw new SecurityException("ses izni yok");
        final int rate = 44100, ch = 2;
        AudioPlaybackCaptureConfiguration cfg = new AudioPlaybackCaptureConfiguration.Builder(projection)
            .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
            .addMatchingUsage(AudioAttributes.USAGE_GAME)
            .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN)
            .build();
        AudioFormat af = new AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .setSampleRate(rate).setChannelMask(AudioFormat.CHANNEL_IN_STEREO).build();
        int min = AudioRecord.getMinBufferSize(rate, AudioFormat.CHANNEL_IN_STEREO, AudioFormat.ENCODING_PCM_16BIT);
        rec = new AudioRecord.Builder().setAudioFormat(af).setBufferSizeInBytes(Math.max(min * 2, 16384))
            .setAudioPlaybackCaptureConfig(cfg).build();
        MediaFormat f = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_AAC, rate, ch);
        f.setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC);
        f.setInteger(MediaFormat.KEY_BIT_RATE, 128_000);
        f.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 16384);
        aenc = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_AAC);
        aenc.configure(f, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
        aenc.start();
        rec.startRecording();
        aInThread = new Thread(() -> {
            byte[] pcm = new byte[4096];
            while (!stopping) {
                int n = rec.read(pcm, 0, pcm.length);
                if (n <= 0) continue;
                // Bu parçanın başlangıç zamanı: şimdi − parçanın süresi
                long ptsUs = System.nanoTime() / 1000 - (n / 4) * 1_000_000L / rate;
                int ix;
                try { ix = aenc.dequeueInputBuffer(20_000); } catch (Exception e) { break; }
                if (ix < 0) continue;
                ByteBuffer in = aenc.getInputBuffer(ix);
                if (in == null) continue;
                in.clear(); in.put(pcm, 0, Math.min(n, in.remaining()));
                aenc.queueInputBuffer(ix, 0, Math.min(n, in.capacity()), ptsUs, 0);
            }
        }, "mirror-audio-in");
        aThread = new Thread(() -> {
            MediaCodec.BufferInfo bi = new MediaCodec.BufferInfo();
            while (!stopping) {
                int ix;
                try { ix = aenc.dequeueOutputBuffer(bi, 100_000); } catch (Exception e) { break; }
                if (ix < 0) continue;
                ByteBuffer b = aenc.getOutputBuffer(ix);
                byte[] d = new byte[bi.size];
                if (b != null) { b.position(bi.offset); b.get(d, 0, bi.size); }
                aenc.releaseOutputBuffer(ix, false);
                if ((bi.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0 || bi.size == 0) continue;
                long base;
                synchronized (this) { base = t0; }
                if (base < 0) continue; // görüntü başlamadan gelen ses atılır
                long pts = bi.presentationTimeUs - base + 1_000_000;
                if (pts < 0) continue;
                TsMuxer m = MirrorHub.muxer;
                if (m == null) break;
                byte[] chunk;
                synchronized (m) { chunk = m.audio(TsMuxer.adts(d, rate, ch), pts); }
                MirrorHub.push(chunk, false);
            }
        }, "mirror-audio");
        aInThread.start();
        aThread.start();
    }

    private void shutdown(boolean stopTv) {
        boolean was = active;
        active = false;
        stopping = true;
        MirrorHub.requestKeyFrame = null;
        MirrorHub.stop();
        try { if (display != null) display.release(); } catch (Exception ignored) { }
        try { if (rec != null) { rec.stop(); rec.release(); } } catch (Exception ignored) { }
        joinQuietly(vThread); joinQuietly(aThread); joinQuietly(aInThread);
        try { if (venc != null) { venc.stop(); venc.release(); } } catch (Exception ignored) { }
        try { if (aenc != null) { aenc.stop(); aenc.release(); } } catch (Exception ignored) { }
        try { if (projection != null) projection.stop(); } catch (Exception ignored) { }
        display = null; rec = null; venc = null; aenc = null; projection = null;
        MirrorHub.muxer = null;
        locks(false);
        if (was && stopTv && tv != null && !tv.isEmpty()) TvLink.send(tv, Ucast.payload(Ucast.KEYS.get("stop"), "", "key", "post"), null);
        if (Build.VERSION.SDK_INT >= 24) stopForeground(STOP_FOREGROUND_REMOVE); else stopForeground(true);
        stopSelf();
    }

    private static void joinQuietly(Thread t) { if (t != null) try { t.join(600); } catch (InterruptedException ignored) { } }

    @Override public void onDestroy() { if (active) shutdown(true); super.onDestroy(); }

    private void locks(boolean on) {
        if (on) {
            if (wake == null) { wake = ((PowerManager) getSystemService(POWER_SERVICE)).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "sungate:mirror"); wake.setReferenceCounted(false); }
            wake.acquire(4 * 3600 * 1000L);
            if (wifi == null) {
                WifiManager wm = (WifiManager) getApplicationContext().getSystemService(WIFI_SERVICE);
                wifi = wm.createWifiLock(Build.VERSION.SDK_INT >= 29 ? WifiManager.WIFI_MODE_FULL_LOW_LATENCY : WifiManager.WIFI_MODE_FULL_HIGH_PERF, "sungate:mirror");
                wifi.setReferenceCounted(false);
            }
            wifi.acquire();
        } else {
            if (wake != null && wake.isHeld()) wake.release();
            if (wifi != null && wifi.isHeld()) wifi.release();
        }
    }

    private void updateNotification() {
        String t = "Ekran TV'ye yansıtılıyor" + (withAudio ? " (sesli)" : " (sessiz)");
        ((NotificationManager) getSystemService(NOTIFICATION_SERVICE)).notify(8, build(t));
    }

    private void startFg(String text) {
        Notification n = build(text);
        if (Build.VERSION.SDK_INT >= 29) startForeground(8, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);
        else startForeground(8, n);
    }

    private Notification build(String text) {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26) nm.createNotificationChannel(new NotificationChannel(CH, "Ekran yansıtma", NotificationManager.IMPORTANCE_LOW));
        PendingIntent open = PendingIntent.getActivity(this, 30, new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
        PendingIntent stop = PendingIntent.getService(this, 31, new Intent(this, MirrorService.class).setAction(ACTION_STOP), PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, CH) : new Notification.Builder(this);
        return b.setSmallIcon(android.R.drawable.ic_menu_slideshow)
            .setContentTitle("SunGate")
            .setContentText(text)
            .setContentIntent(open)
            .setOngoing(true)
            .addAction(new Notification.Action.Builder(Icon.createWithResource(this, android.R.drawable.ic_menu_close_clear_cancel), "Yansıtmayı durdur", stop).build())
            .build();
    }
}
