package com.sungate.cast;

import android.Manifest;
import android.app.Activity;
import android.content.ClipData;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Vibrator;
import android.view.KeyEvent;
import android.webkit.JavascriptInterface;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.Charset;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

/**
 * SunGate Mobil: bilgisayar olmadan telefondan TV'ye.
 * Arayüz HTML (assets/www); TV ile konuşma, dosya sunma ve slayt gösterisi burada (Java).
 */
public class MainActivity extends Activity {
    private static final int PICK = 41, MIRROR = 42, MIC = 43, VOICE = 44;
    private boolean mirrorAudio = false;
    private static final String HOME = "file:///android_asset/www/index.html";
    private WebView web;
    private SharedPreferences prefs;
    private String pendingShare;
    private boolean pageReady;

    @Override
    protected void onResume() {
        super.onResume();
        // TV sinyal dinleyicisi durduysa (Wi-Fi kapalıydı, port meşguldü) uygulamaya dönünce yeniden başlar
        TvLink.startDiscovery(this);
    }

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        prefs = getSharedPreferences("sungate", MODE_PRIVATE);
        TvLink.startDiscovery(this);
        MediaServer.get(this);
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 1);
        }
        web = new WebView(this);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        web.setBackgroundColor(0xFF0F1115);
        web.addJavascriptInterface(new Bridge(), "Native");
        web.setWebViewClient(new WebViewClient() {
            /** Yalnız uygulamanın sayfası ve bilgisayar paneli burada açılır; başka site "Native" köprüsüne (kumanda, ağ) ulaşamasın */
            @Override public boolean shouldOverrideUrlLoading(WebView v, android.webkit.WebResourceRequest r) {
                Uri u = r.getUrl();
                String url = u.toString(), pc = prefs.getString("pcUrl", "");
                if (url.startsWith(HOME) || (!pc.isEmpty() && (url.equals(pc) || url.startsWith(pc + "/")))) return false;
                if (r.isForMainFrame() && ("https".equals(u.getScheme()) || "http".equals(u.getScheme()))) {
                    try { startActivity(new Intent(Intent.ACTION_VIEW, u).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); } catch (Exception ignored) { }
                }
                return true;
            }
            @Override public void onPageFinished(WebView v, String url) {
                pageReady = true;
                if (pendingShare != null) { js("__sg.shared(" + pendingShare + ")"); pendingShare = null; }
            }
        });
        setContentView(web);
        web.loadUrl(HOME);
        // Bildirim kumandası açık bırakıldıysa geri getir
        if (StreamService.remoteEnabled(this)) StreamService.setRemote(this, true);
        handleShare(getIntent());
        Scheduler.reschedule(this); // güncellemeden sonra alarmlar kaybolmasın
        pcPin = prefs.getString("pcPin", "");
        // Bilgisayar açıksa uyandırma adresini (MAC) öğren: sonra uykudayken de uyandırılabilsin
        final String pc0 = prefs.getString("pcUrl", "");
        if (!pc0.isEmpty()) new Thread(() -> PcLink.alive(prefs, pc0, 2500)).start();
    }

    @Override protected void onNewIntent(Intent i) { super.onNewIntent(i); handleShare(i); }

    /** Telefonun ses tuşları TV'nin sesini değiştirir (uygulama açıkken; ayarlardan kapatılabilir) */
    @Override
    public boolean onKeyDown(int code, KeyEvent e) {
        if ((code == KeyEvent.KEYCODE_VOLUME_UP || code == KeyEvent.KEYCODE_VOLUME_DOWN) && volKeysActive()) {
            String path = Ucast.KEYS.get(code == KeyEvent.KEYCODE_VOLUME_UP ? "volume_up" : "volume_down");
            TvLink.send(tvIp(), Ucast.payload(path, "", "key", "post"), null);
            return true;
        }
        return super.onKeyDown(code, e);
    }

    @Override
    public boolean onKeyUp(int code, KeyEvent e) {
        if ((code == KeyEvent.KEYCODE_VOLUME_UP || code == KeyEvent.KEYCODE_VOLUME_DOWN) && volKeysActive()) return true;
        return super.onKeyUp(code, e);
    }

    private boolean volKeysActive() {
        String u = web.getUrl();
        return prefs.getBoolean("volKeys", true) && !tvIp().isEmpty() && (u == null || u.startsWith("file:"));
    }

    @Override
    public void onBackPressed() {
        // Bilgisayar paneli açıksa: önce panelin kendi geçmişi, sonra uygulamaya dön
        String u = web.getUrl();
        if (u != null && !u.startsWith("file:")) {
            android.webkit.WebBackForwardList h = web.copyBackForwardList();
            android.webkit.WebHistoryItem prev = h.getCurrentIndex() > 0 ? h.getItemAtIndex(h.getCurrentIndex() - 1) : null;
            if (prev != null && prev.getUrl() != null && !prev.getUrl().startsWith("file:")) web.goBack();
            else web.loadUrl(HOME);
            return;
        }
        web.evaluateJavascript("window.__sg ? __sg.back() : false", v -> { if (!"true".equals(v)) MainActivity.super.onBackPressed(); });
    }

    private void js(String code) { runOnUiThread(() -> web.evaluateJavascript("window.__sg && " + code, null)); }

    /** Başka uygulamadan "Paylaş → SunGate" */
    private void handleShare(Intent i) {
        if (i == null || i.getAction() == null) return;
        try {
            JSONObject o = new JSONObject();
            if ("com.sungate.cast.OPEN".equals(i.getAction())) {
                // Ana ekran kısayolu: ilgili sekmeyi aç
                o.put("type", "view").put("view", String.valueOf(i.getStringExtra("view")));
                setIntent(new Intent());
                if (pageReady) js("__sg.shared(" + o + ")"); else pendingShare = o.toString();
                return;
            }
            if (Intent.ACTION_SEND.equals(i.getAction()) && i.getStringExtra(Intent.EXTRA_TEXT) != null && i.getParcelableExtra(Intent.EXTRA_STREAM) == null) {
                o.put("type", "text").put("text", i.getStringExtra(Intent.EXTRA_TEXT)).put("subject", i.getStringExtra(Intent.EXTRA_SUBJECT));
            } else {
                List<Uri> uris = new ArrayList<>();
                if (Intent.ACTION_SEND.equals(i.getAction())) { Uri u = i.getParcelableExtra(Intent.EXTRA_STREAM); if (u != null) uris.add(u); }
                else if (Intent.ACTION_SEND_MULTIPLE.equals(i.getAction())) { ArrayList<Uri> l = i.getParcelableArrayListExtra(Intent.EXTRA_STREAM); if (l != null) uris.addAll(l); }
                if (uris.isEmpty()) return;
                o.put("type", "files").put("items", itemsJson(uris));
            }
            setIntent(new Intent()); // döndürmede ikinci kez işlenmesin
            if (pageReady) js("__sg.shared(" + o + ")"); else pendingShare = o.toString();
        } catch (Exception ignored) { }
    }

    private JSONArray itemsJson(List<Uri> uris) throws Exception {
        JSONArray a = new JSONArray();
        MediaServer ms = MediaServer.get(this);
        List<MediaServer.Item> reg = new ArrayList<>();
        for (Uri u : uris) {
            MediaServer.Item it = ms.register(u);
            reg.add(it);
            a.put(new JSONObject().put("token", it.token).put("name", it.name).put("mime", it.mime).put("size", it.size));
        }
        checkCompat(reg);
        return a;
    }

    @Override
    protected void onActivityResult(int req, int res, Intent data) {
        super.onActivityResult(req, res, data);
        if (req == VOICE) {
            ArrayList<String> heard = res == RESULT_OK && data != null ? data.getStringArrayListExtra(android.speech.RecognizerIntent.EXTRA_RESULTS) : null;
            js("__sg.heard(" + (heard == null ? "[]" : new JSONArray(heard).toString()) + ")");
            return;
        }
        if (req == MIRROR) {
            if (res == RESULT_OK && data != null) MirrorService.start(this, res, data, mirrorAudio);
            else js("__sg.err('Ekran yansıtma izni verilmedi.')");
            return;
        }
        if (req != PICK) return;
        List<Uri> uris = new ArrayList<>();
        if (res == RESULT_OK && data != null) {
            ClipData clip = data.getClipData();
            if (clip != null) for (int i = 0; i < clip.getItemCount(); i++) uris.add(clip.getItemAt(i).getUri());
            else if (data.getData() != null) uris.add(data.getData());
        }
        try { js("__sg.picked(" + itemsJson(uris) + ")"); } catch (Exception e) { js("__sg.picked([])"); }
    }

    /** Seçilen videoların TV uyumluluğunu arka planda incele; sonuç __sg.compat(token, bilgi) ile gelir */
    private void checkCompat(List<MediaServer.Item> items) {
        new Thread(() -> {
            for (MediaServer.Item it : items) {
                if (it.mime == null || !it.mime.startsWith("video/")) continue;
                JSONObject r = MediaCheck.analyze(this, it);
                js("__sg.compat(" + JSONObject.quote(it.token) + ", " + r + ")");
            }
        }).start();
    }

    private String tvIp() { return TvLink.resolveTv(this); }

    private String typeFor(String mime) {
        if (mime == null) return "video";
        if (mime.startsWith("image/")) return "imag";
        if (mime.startsWith("audio/")) return "music";
        return "video";
    }

    /** Ekran yansıtma: (ses istendiyse önce ses izni) → sistemin "ekran kaydı" onayı → MirrorService */
    private void beginMirror(boolean audio) {
        mirrorAudio = audio && Build.VERSION.SDK_INT >= 29;
        if (mirrorAudio && checkSelfPermission(Manifest.permission.RECORD_AUDIO) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, MIC);
            return;
        }
        askProjection();
    }

    private void askProjection() {
        android.media.projection.MediaProjectionManager mpm = (android.media.projection.MediaProjectionManager) getSystemService(MEDIA_PROJECTION_SERVICE);
        startActivityForResult(mpm.createScreenCaptureIntent(), MIRROR);
    }

    @Override
    public void onRequestPermissionsResult(int req, String[] perms, int[] grants) {
        super.onRequestPermissionsResult(req, perms, grants);
        if (req != MIC) return;
        if (grants.length == 0 || grants[0] != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            mirrorAudio = false;
            js("__sg.err('Ses izni verilmedi: ekran sessiz yansıtılacak.')");
        }
        askProjection();
    }

    private boolean batteryFree() {
        android.os.PowerManager pm = (android.os.PowerManager) getSystemService(POWER_SERVICE);
        return pm != null && pm.isIgnoringBatteryOptimizations(getPackageName());
    }

    /** JavaScript'ten çağrılan köprü (window.Native) */
    final class Bridge {
        @JavascriptInterface public String state() {
            try {
                String ip = tvIp();
                JSONObject o = new JSONObject()
                    .put("tvIp", ip)
                    .put("devices", TvLink.devicesJson())
                    .put("localIp", TvLink.localIp(ip.isEmpty() ? null : ip))
                    .put("port", MediaServer.get(MainActivity.this).port())
                    .put("serving", StreamService.isStreaming())
                    .put("volKeys", prefs.getBoolean("volKeys", true))
                    .put("imgOptimize", prefs.getBoolean("imgOptimize", true))
                    .put("notifRemote", StreamService.remoteEnabled(MainActivity.this))
                    .put("pcUrl", prefs.getString("pcUrl", ""))
                    .put("pcPinSet", !pcPin.isEmpty())
                    .put("pcWake", PcLink.canWake(prefs))
                    .put("sleepLeft", StreamService.sleepAt > 0 ? Math.max(0, (StreamService.sleepAt - System.currentTimeMillis()) / 1000) : 0)
                    .put("sleepPower", StreamService.sleepPower);
                JSONObject sl = new JSONObject().put("active", !StreamService.slides.isEmpty());
                if (!StreamService.slides.isEmpty()) {
                    int i = Math.min(StreamService.slideIndex, StreamService.slides.size() - 1);
                    sl.put("index", i).put("total", StreamService.slides.size()).put("paused", StreamService.slidePaused)
                      .put("seconds", StreamService.slideSeconds).put("title", StreamService.slides.get(i).name);
                }
                JSONObject q = new JSONObject().put("active", !StreamService.queue.isEmpty());
                if (!StreamService.queue.isEmpty()) {
                    int i = Math.min(StreamService.qIndex, StreamService.queue.size() - 1);
                    q.put("index", i).put("total", StreamService.queue.size()).put("title", StreamService.queue.get(i).name);
                    JSONArray names = new JSONArray();
                    synchronized (StreamService.queue) { for (MediaServer.Item it : StreamService.queue) names.put(it.name); }
                    q.put("names", names);
                }
                o.put("queue", q);
                o.put("mirror", new JSONObject().put("active", MirrorService.active).put("audio", MirrorService.withAudio)
                    .put("tvs", MirrorHub.clientCount()).put("mb", MirrorHub.bytesSent / 1048576)
                    .put("since", MirrorService.active ? (System.currentTimeMillis() - MirrorService.startedAt) / 1000 : 0)
                    .put("error", MirrorService.error == null ? "" : MirrorService.error)
                    .put("audioSupported", Build.VERSION.SDK_INT >= 29));
                return o.put("slides", sl).toString();
            } catch (Exception e) { return "{}"; }
        }

        @JavascriptInterface public void setTv(String ip) {
            String v = ip == null ? "" : ip.trim();
            // Kimliği (uuid) de sakla: TV'nin IP'si değişirse yeniden bulunabilsin
            prefs.edit().putString("tvIp", v).putString("tvUuid", TvLink.uuidFor(v)).apply();
        }

        private boolean ready() {
            if (tvIp().isEmpty()) { js("__sg.err('TV seçilmedi. Ayarlar\\'dan TV\\'yi bulun veya IP adresini yazın.')"); return false; }
            return true;
        }

        private void send(String payload, String label) {
            TvLink.send(tvIp(), payload, err -> {
                if (err != null) js("__sg.err(" + JSONObject.quote(label + ": " + err) + ")");
            });
        }

        @JavascriptInterface public boolean key(String cmd) {
            String path = Ucast.KEYS.get(cmd);
            if (path == null || !ready()) return false;
            // Çalma listesi sürerken ⏮ ⏭ ⏹ listeyi yönetir; ⏸/▶ süre hesabına yansır
            if (StreamService.controlQueue("previous".equals(cmd) ? "prev" : cmd)) return true;
            send(Ucast.payload(path, "", "key", "post"), "Kumanda");
            return true;
        }

        /** type: video | music | imag | m3u */
        @JavascriptInterface public boolean cast(String url, String title, String type) {
            if (!ready() || url == null || url.trim().isEmpty()) return false;
            url = url.trim();
            String t = type == null || type.isEmpty() ? "video" : type;
            String payload;
            if ("video".equals(t) && url.length() > 700) {
                String down = "http://" + TvLink.localIp(tvIp()) + ":" + MediaServer.get(MainActivity.this).port() + MediaServer.get(MainActivity.this).registerDown(url);
                payload = Ucast.payload(down, title, "video", "down");
            } else {
                payload = Ucast.payload(url, title, t, "m3u".equals(t) ? "down" : "play");
            }
            MirrorService.stopQuiet(MainActivity.this);
            send(payload, "Gönderme");
            return true;
        }

        /** Telefondaki dosyayı TV'ye gönder (TV dosyayı telefondan okur) */
        @JavascriptInterface public boolean castItem(String token) {
            MediaServer ms = MediaServer.get(MainActivity.this);
            MediaServer.Item it = ms.item(token);
            if (it == null || !ready()) return false;
            String local = TvLink.localIp(tvIp());
            if (local == null) { js("__sg.err('Telefon Wi-Fi ağına bağlı değil.')"); return false; }
            MirrorService.stopQuiet(MainActivity.this);
            StreamService.controlSlides("stop");
            StreamService.controlQueue("stop");
            String url = "http://" + local + ":" + ms.port() + "/m/" + it.token;
            ms.prefetch(it);
            StreamService.startStreaming(MainActivity.this, it.name);
            send(Ucast.payload(url, it.name, typeFor(it.mime), "play"), "Gönderme");
            return true;
        }

        @JavascriptInterface public void pick(boolean multiple) {
            Intent i = new Intent(Intent.ACTION_GET_CONTENT).setType("*/*").addCategory(Intent.CATEGORY_OPENABLE)
                .putExtra(Intent.EXTRA_MIME_TYPES, new String[]{"image/*", "video/*", "audio/*"})
                .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple);
            runOnUiThread(() -> startActivityForResult(Intent.createChooser(i, "TV'de açılacak dosya"), PICK));
        }

        @JavascriptInterface public boolean slideshow(String tokensJson, int seconds, boolean loop, boolean shuffle) {
            if (!ready()) return false;
            try {
                JSONArray a = new JSONArray(tokensJson);
                List<MediaServer.Item> items = new ArrayList<>();
                MediaServer ms = MediaServer.get(MainActivity.this);
                for (int i = 0; i < a.length(); i++) { MediaServer.Item it = ms.item(a.getString(i)); if (it != null) items.add(it); }
                if (items.isEmpty()) return false;
                if (shuffle) Collections.shuffle(items);
                MirrorService.stopQuiet(MainActivity.this);
                StreamService.startSlides(MainActivity.this, items, tvIp(), seconds, loop);
                return true;
            } catch (Exception e) { return false; }
        }

        @JavascriptInterface public void slide(String action) { StreamService.controlSlides(action); }

        /** Birden fazla video / müzik: sırayla çal */
        @JavascriptInterface public boolean playlist(String tokensJson, boolean loop, boolean shuffle) {
            if (!ready()) return false;
            if (TvLink.localIp(tvIp()) == null) { js("__sg.err('Telefon Wi-Fi ağına bağlı değil.')"); return false; }
            try {
                JSONArray a = new JSONArray(tokensJson);
                List<MediaServer.Item> items = new ArrayList<>();
                MediaServer ms = MediaServer.get(MainActivity.this);
                for (int i = 0; i < a.length(); i++) { MediaServer.Item it = ms.item(a.getString(i)); if (it != null) items.add(it); }
                if (items.isEmpty()) return false;
                if (shuffle) Collections.shuffle(items);
                MirrorService.stopQuiet(MainActivity.this);
                StreamService.startQueue(MainActivity.this, items, tvIp(), loop);
                return true;
            } catch (Exception e) { return false; }
        }

        /** next | prev | stop | play(index) */
        @JavascriptInterface public void queue(String action, int index) {
            if ("goto".equals(action)) { StreamService.controlQueue("goto:" + index); return; }
            StreamService.controlQueue(action);
        }

        /** Uyku zamanlayıcısı: dakika (0 = iptal), power = TV'yi de kapat */
        @JavascriptInterface public void sleep(int minutes, boolean power) { StreamService.setSleep(MainActivity.this, minutes, power); }

        @JavascriptInterface public void stopServing() { StreamService.stopStreaming(MainActivity.this); }

        // ── Ayarlar ──
        @JavascriptInterface public void setPref(String key, boolean v) {
            if (!java.util.Arrays.asList("notifRemote", "volKeys", "imgOptimize").contains(key)) return;
            if ("notifRemote".equals(key)) { StreamService.setRemote(MainActivity.this, v); return; }
            prefs.edit().putBoolean(key, v).apply();
        }

        // ── Bilgisayardaki SunGate paneli (açıksa YouTube vb. onun üzerinden) ──
        @JavascriptInterface public void setPcPin(String pin) {
            pcPin = pin == null ? "" : pin.trim();
            prefs.edit().putString("pcPin", pcPin).apply();
        }

        @JavascriptInterface public void setPc(String url) { prefs.edit().putString("pcUrl", url == null ? "" : url.trim().replaceAll("/+$", "")).apply(); }

        /** Ev ağında SunGate sunucusu arar (kayıtlı adresin portu ve 3000; yaklaşık 3-5 sn) */
        @JavascriptInterface public void findPc() {
            new Thread(() -> {
                // Kayıtlı bilgisayar uykudaysa önce uyandırılır (yoksa ağda bulunamaz)
                String saved = prefs.getString("pcUrl", "");
                if (!saved.isEmpty() && PcLink.canWake(prefs) && !PcLink.alive(prefs, saved, 1500)) awake(saved);
                String found = scanForPc();
                if (found != null) { prefs.edit().putString("pcUrl", found).apply(); PcLink.alive(prefs, found, 2500); }
                js("__sg.pcFound(" + JSONObject.quote(found == null ? "" : found) + ")");
            }).start();
        }

        /** Linki bilgisayar üzerinden TV'ye gönder (yt-dlp, dönüştürme bilgisayarda yapılır) */
        @JavascriptInterface public void pcCast(String videoUrl, String title) {
            final String pc = prefs.getString("pcUrl", "");
            new Thread(() -> {
                try {
                    if (pc.isEmpty()) { js("__sg.pcResult(false, " + JSONObject.quote("Bilgisayar paneli bulunamadı (TV sekmesi › Ağda ara).") + ")"); return; }
                    if (!awake(pc)) { js("__sg.pcResult(false, " + JSONObject.quote(PcLink.unreachable(prefs)) + ")"); return; }
                    JSONObject body = new JSONObject().put("videoUrl", videoUrl).put("title", title);
                    if (!tvIp().isEmpty()) body.put("tvIp", tvIp());
                    JSONObject r = new JSONObject(post(pc + "/api/cast", body.toString()));
                    String msg = r.optBoolean("success") ? "" : PcLink.errorText(r);
                    js("__sg.pcResult(" + r.optBoolean("success") + ", " + JSONObject.quote(msg) + ")");
                } catch (Exception e) {
                    js("__sg.pcResult(false, " + JSONObject.quote("Bilgisayara ulaşılamadı: " + e.getMessage()) + ")");
                }
            }).start();
        }

        /** Telefondaki videoyu bilgisayar dönüştürsün: PC dosyayı telefondan okur, TV'nin açabileceği biçimde yollar */
        @JavascriptInterface public boolean pcCastItem(String token, int durationSec) {
            MediaServer ms = MediaServer.get(MainActivity.this);
            MediaServer.Item it = ms.item(token);
            final String pc = prefs.getString("pcUrl", "");
            if (it == null || !ready()) return false;
            if (pc.isEmpty()) { js("__sg.err('Bilgisayar paneli bulunamadı (TV sekmesi → Ağda ara).')"); return false; }
            String local = TvLink.localIp(tvIp());
            if (local == null) { js("__sg.err('Telefon Wi-Fi ağına bağlı değil.')"); return false; }
            MirrorService.stopQuiet(MainActivity.this);
            StreamService.controlSlides("stop");
            StreamService.controlQueue("stop");
            StreamService.startStreaming(MainActivity.this, it.name + " (bilgisayar dönüştürüyor)");
            final String url = "http://" + local + ":" + ms.port() + "/m/" + it.token;
            new Thread(() -> {
                try {
                    if (!awake(pc)) { js("__sg.pcItemResult(false, " + JSONObject.quote(PcLink.unreachable(prefs)) + ")"); return; }
                    JSONObject body = new JSONObject().put("videoUrl", url).put("title", it.name)
                        .put("useFfmpeg", true).put("streamType", "file").put("tvIp", tvIp());
                    if (durationSec > 0) body.put("duration", durationSec);
                    JSONObject r = new JSONObject(post(pc + "/api/cast", body.toString()));
                    String msg = r.optBoolean("success") ? "" : PcLink.errorText(r);
                    js("__sg.pcItemResult(" + r.optBoolean("success") + ", " + JSONObject.quote(msg) + ")");
                } catch (Exception e) {
                    js("__sg.pcItemResult(false, " + JSONObject.quote("Bilgisayara ulaşılamadı: " + e.getMessage()) + ")");
                }
            }).start();
            return true;
        }

        /** Ayar yedeği gibi metni Android'in "Paylaş" menüsüyle gönder (Drive, WhatsApp'ta kendine, e-posta…) */
        @JavascriptInterface public void shareText(String text, String subject) {
            Intent i = new Intent(Intent.ACTION_SEND).setType("text/plain")
                .putExtra(Intent.EXTRA_TEXT, text).putExtra(Intent.EXTRA_SUBJECT, subject);
            runOnUiThread(() -> startActivity(Intent.createChooser(i, subject)));
        }

        // ── Zamanlı işler (Scheduler) ──
        @JavascriptInterface public String schedules() {
            try {
                org.json.JSONArray list = Scheduler.load(MainActivity.this);
                long now = System.currentTimeMillis();
                for (int i = 0; i < list.length(); i++) { JSONObject o = list.getJSONObject(i); o.put("nextAt", Scheduler.next(o, now)); }
                return new JSONObject().put("items", list).put("exact", Scheduler.exactAllowed(MainActivity.this)).put("battery", batteryFree()).toString();
            } catch (Exception e) { return "{\"items\":[]}"; }
        }
        @JavascriptInterface public boolean saveSchedules(String json) {
            try { Scheduler.save(MainActivity.this, json); return true; }
            catch (Exception e) { js("__sg.err(" + JSONObject.quote("Zamanlı iş kaydedilemedi: " + e.getMessage()) + ")"); return false; }
        }
        /** Android 12+: "Alarm ve hatırlatıcı" izni ekranı */
        @JavascriptInterface public void openExactSettings() {
            if (Build.VERSION.SDK_INT < 31) return;
            runOnUiThread(() -> {
                try { startActivity(new Intent(android.provider.Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM, Uri.parse("package:" + getPackageName()))); }
                catch (Exception e) { js("__sg.err('Ayar ekranı açılamadı.')"); }
            });
        }
        /** Pil optimizasyonundan muaf tut: telefon uykudayken de zamanlı iş Wi-Fi'ye çıkabilsin */
        @JavascriptInterface public void openBatterySettings() {
            runOnUiThread(() -> {
                try { startActivity(new Intent(android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + getPackageName()))); }
                catch (Exception e) {
                    try { startActivity(new Intent(android.provider.Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)); } catch (Exception ignored) { }
                }
            });
        }

        // ── Bağlantı testi ──
        @JavascriptInterface public void diag() {
            final String tv = tvIp(), pc = prefs.getString("pcUrl", "");
            new Thread(() -> {
                try {
                    JSONObject o = new JSONObject();
                    String local = TvLink.localIp(tv.isEmpty() ? null : tv);
                    o.put("wifi", local != null).put("phoneIp", local == null ? "" : local).put("tvIp", tv)
                     .put("tvSeenSec", tv.isEmpty() ? -1 : TvLink.lastSeenAgo(tv) / 1000)
                     .put("sameSubnet", local != null && !tv.isEmpty() && local.substring(0, local.lastIndexOf('.')).equals(tv.contains(".") ? tv.substring(0, tv.lastIndexOf('.')) : ""))
                     .put("devices", TvLink.devicesJson().length())
                     .put("serverPort", MediaServer.get(MainActivity.this).port())
                     .put("pcUrl", pc).put("exact", Scheduler.exactAllowed(MainActivity.this)).put("battery", batteryFree());
                    // TV ağda yanıt veriyor mu (ICMP olmayabilir; zaman aşımı "kapalı" demek değildir)
                    boolean tvPing = false;
                    if (!tv.isEmpty()) try { tvPing = java.net.InetAddress.getByName(tv).isReachable(1500); } catch (Exception ignored) { }
                    o.put("tvPing", tvPing);
                    String pcState = "none";
                    if (!pc.isEmpty()) pcState = PcLink.alive(prefs, pc, 2500) ? "ok" : PcLink.canWake(prefs) ? "asleep" : "unreachable";
                    o.put("pc", pcState).put("pcWake", PcLink.canWake(prefs));
                    js("__sg.diag(" + o + ")");
                } catch (Exception e) { js("__sg.diag(null)"); }
            }).start();
        }

        /** Sesli komut: Android'in (Google) konuşma tanıma penceresi; sonuç __sg.heard([...]) ile gelir */
        @JavascriptInterface public boolean listen() {
            Intent i = new Intent(android.speech.RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
                .putExtra(android.speech.RecognizerIntent.EXTRA_LANGUAGE_MODEL, android.speech.RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                .putExtra(android.speech.RecognizerIntent.EXTRA_LANGUAGE, "tr-TR")
                .putExtra(android.speech.RecognizerIntent.EXTRA_MAX_RESULTS, 5)
                .putExtra(android.speech.RecognizerIntent.EXTRA_PROMPT, "Komut söyleyin: \"sesi aç\", \"TRT 1 aç\"…");
            if (i.resolveActivity(getPackageManager()) == null) {
                js("__sg.err('Bu telefonda konuşma tanıma yok. Google uygulamasını (veya Google Ses Hizmetleri) kurun.')");
                return false;
            }
            runOnUiThread(() -> {
                try { startActivityForResult(i, VOICE); }
                catch (Exception e) { js("__sg.err('Konuşma tanıma açılamadı.')"); }
            });
            return true;
        }

        /** IPTV kanallarını yokla: ilerleme __sg.linkProgress(id, bitti, toplam, [indeks, açık]) ile gelir */
        @JavascriptInterface public void checkLinks(final String id, String urlsJson) {
            final org.json.JSONArray urls;
            try { urls = new org.json.JSONArray(urlsJson); } catch (Exception e) { return; }
            final int total = Math.min(urls.length(), 600);
            final java.util.concurrent.ExecutorService pool = java.util.concurrent.Executors.newFixedThreadPool(10);
            final java.util.concurrent.atomic.AtomicInteger done = new java.util.concurrent.atomic.AtomicInteger();
            // Önceki kontrol hâlâ sürüyorsa durdurulur (bekleyen işler atılır, çalışanlar kesilir)
            java.util.concurrent.ExecutorService old = linkPool;
            if (old != null) old.shutdownNow();
            linkPool = pool;
            linkCheckId = id;
            for (int i = 0; i < total; i++) {
                final int idx = i;
                final String u = urls.optString(i);
                pool.execute(() -> {
                    if (!id.equals(linkCheckId)) return; // yeni kontrol başladı / iptal
                    boolean ok = LinkCheck.alive(u);
                    js("__sg.linkProgress(" + JSONObject.quote(id) + "," + done.incrementAndGet() + "," + total + "," + idx + "," + ok + ")");
                });
            }
            pool.shutdown();
        }
        @JavascriptInterface public void cancelLinks() {
            linkCheckId = "";
            java.util.concurrent.ExecutorService p = linkPool;
            linkPool = null;
            if (p != null) p.shutdownNow();
        }

        /** İnternetteki bir videoyu telefon üzerinden aktararak TV'de aç (https / yönlendirme sorunu olmasın) */
        @JavascriptInterface public boolean castRelay(String url, String title) {
            if (!ready() || url == null || !url.matches("(?i)https?://.+")) return false;
            String local = TvLink.localIp(tvIp());
            if (local == null) { js("__sg.err('Telefon Wi-Fi ağına bağlı değil.')"); return false; }
            MediaServer ms = MediaServer.get(MainActivity.this);
            MirrorService.stopQuiet(MainActivity.this);
            StreamService.controlSlides("stop");
            StreamService.controlQueue("stop");
            StreamService.startStreaming(MainActivity.this, title);
            String u = "http://" + local + ":" + ms.port() + ms.registerRemote(url.trim());
            send(Ucast.payload(u, title == null ? "Film" : title, "video", "play"), "Gönderme");
            return true;
        }

        @JavascriptInterface public boolean mirror(boolean audio) {
            if (!ready()) return false;
            if (TvLink.localIp(tvIp()) == null) { js("__sg.err('Telefon Wi-Fi ağına bağlı değil.')"); return false; }
            runOnUiThread(() -> beginMirror(audio));
            return true;
        }
        @JavascriptInterface public void mirrorStop() { MirrorService.stop(MainActivity.this); }
        @JavascriptInterface public void mirrorResend() { MirrorService.resend(MainActivity.this); }

        /** Tarayıcıda aç (yalnız https; ör. "Nerede izlenir?" sayfası) */
        @JavascriptInterface public void openUrl(String url) {
            if (url == null || !url.startsWith("https://")) return;
            runOnUiThread(() -> {
                try { startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); }
                catch (Exception e) { js("__sg.err('Tarayıcı açılamadı.')"); }
            });
        }

        @JavascriptInterface public void openPanel() {
            String pc = prefs.getString("pcUrl", "");
            if (pc.isEmpty()) return;
            new Thread(() -> {
                if (awake(pc)) runOnUiThread(() -> web.loadUrl(pc + "/"));
                else js("__sg.err(" + JSONObject.quote(PcLink.unreachable(prefs)) + ")");
            }).start();
        }

        // ── Bilgisayarı uyandır / uyut ──
        @JavascriptInterface public void pcWake() {
            final String pc = prefs.getString("pcUrl", "");
            new Thread(() -> {
                boolean ok = !pc.isEmpty() && awake(pc);
                js("__sg.pcWoke(" + ok + ", " + JSONObject.quote(ok ? "" : pc.isEmpty() ? "Bilgisayar paneli bulunamadı (Ağda ara)." : PcLink.unreachable(prefs)) + ")");
            }).start();
        }

        /** force: yayın / kayıt sürse de uyut */
        @JavascriptInterface public void pcSleep(boolean force) {
            final String pc = prefs.getString("pcUrl", "");
            new Thread(() -> {
                try {
                    if (pc.isEmpty()) throw new Exception("Bilgisayar paneli bulunamadı");
                    JSONObject r = new JSONObject(PcLink.post(pc + "/api/power/sleep", new JSONObject().put("force", force).toString(), 10000));
                    boolean ok = r.optBoolean("success");
                    js("__sg.pcSlept(" + ok + ", " + JSONObject.quote(ok ? "" : PcLink.errorText(r)) + ", " + "BUSY".equals(r.optString("code")) + ")");
                } catch (Exception e) {
                    js("__sg.pcSlept(false, " + JSONObject.quote("Bilgisayara ulaşılamadı (zaten uyuyor olabilir).") + ", false)");
                }
            }).start();
        }

        /** Uygulama içi tarayıcı: sitedeki videoyu yakalar, bilgisayar üzerinden TV'de açar */
        @JavascriptInterface public void openBrowser(String url) {
            runOnUiThread(() -> {
                Intent i = new Intent(MainActivity.this, BrowserActivity.class);
                if (url != null && !url.trim().isEmpty()) i.putExtra("url", url.trim());
                startActivity(i);
            });
        }

        /** İnternetten metin indir (IPTV listesi); tarayıcı kısıtlamasına (CORS) takılmadan */
        @JavascriptInterface public void fetch(final String id, final String url) {
            new Thread(() -> {
                try {
                    String text = download(url, 0);
                    js("__sg.fetched(" + JSONObject.quote(id) + ", true, " + JSONObject.quote(text) + ")");
                } catch (Exception e) {
                    js("__sg.fetched(" + JSONObject.quote(id) + ", false, " + JSONObject.quote(String.valueOf(e.getMessage())) + ")");
                }
            }).start();
        }

        @JavascriptInterface public void vibrate(int ms) {
            try { ((Vibrator) getSystemService(Context.VIBRATOR_SERVICE)).vibrate(ms); } catch (Exception ignored) { }
        }

        @JavascriptInterface public String version() { return "2.6"; }
    }

    /** Bilgisayar uykudaysa uyandırır ve sunucunun cevap vermesini bekler (arka plan iş parçacığında) */
    private boolean awake(String pc) {
        return PcLink.ensureAwake(prefs, pc, m -> js("__sg.info(" + JSONObject.quote(m) + ")"));
    }

    /** Ağdaki SunGate sunucusunu bulur: önce kayıtlı adres, sonra aynı alt ağın tamamı (paralel) */
    private String scanForPc() {
        String saved = prefs.getString("pcUrl", "");
        if (!saved.isEmpty() && isSunGate(saved, 1500)) return saved;
        String local = TvLink.localIp(tvIp().isEmpty() ? null : tvIp());
        if (local == null) return null;
        String prefix = local.substring(0, local.lastIndexOf('.') + 1);
        // Sunucunun portu ayarlardan değiştirilmiş olabilir: kayıtlı adresin portu da taranır
        java.util.LinkedHashSet<Integer> ports = new java.util.LinkedHashSet<>();
        try { int sp = new URL(saved).getPort(); if (sp > 0) ports.add(sp); } catch (Exception ignored) { }
        ports.add(3000);
        ExecutorService pool = Executors.newFixedThreadPool(48);
        AtomicReference<String> hit = new AtomicReference<>();
        for (int port : ports) {
            for (int i = 1; i < 255; i++) {
                final String url = "http://" + prefix + i + ":" + port;
                if ((prefix + i).equals(local)) continue;
                pool.execute(() -> { if (hit.get() == null && isSunGate(url, 700)) hit.compareAndSet(null, url); });
            }
        }
        pool.shutdown();
        try { pool.awaitTermination(15, TimeUnit.SECONDS); } catch (InterruptedException ignored) { }
        pool.shutdownNow();
        return hit.get();
    }

    private static boolean isSunGate(String base, int timeout) {
        try {
            HttpURLConnection c = (HttpURLConnection) new URL(base + "/api/health").openConnection();
            c.setConnectTimeout(timeout);
            c.setReadTimeout(timeout * 2);
            if (c.getResponseCode() != 200) return false;
            try (InputStream in = c.getInputStream()) {
                byte[] b = new byte[4096];
                int n = in.read(b);
                String s = n > 0 ? new String(b, 0, n, StandardCharsets.UTF_8) : "";
                return s.contains("\"playback\"") || s.contains("\"ffmpeg\"") || s.contains("favoritesVersion") || s.contains("\"app\":\"sungate\"");
            }
        } catch (Exception e) { return false; }
    }

    /** Bilgisayar paneline şifre konduysa her isteğe eklenir (TV sekmesinde girilir) */
    static volatile String pcPin = "";
    private static volatile String linkCheckId = "";
    private static volatile java.util.concurrent.ExecutorService linkPool;

    private static String post(String url, String json) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        if (!pcPin.isEmpty()) c.setRequestProperty("X-SunGate-Pin", pcPin);
        c.setConnectTimeout(5000);
        c.setReadTimeout(180000); // site çözme / dönüştürme başlatma uzun sürebilir
        c.setRequestMethod("POST");
        c.setDoOutput(true);
        c.setRequestProperty("Content-Type", "application/json; charset=utf-8");
        c.getOutputStream().write(json.getBytes(StandardCharsets.UTF_8));
        InputStream in = c.getResponseCode() >= 400 ? c.getErrorStream() : c.getInputStream();
        ByteArrayOutputStream bo = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while (in != null && (n = in.read(buf)) > 0) bo.write(buf, 0, n);
        return bo.toString("UTF-8");
    }

    private static String download(String url, int depth) throws Exception {
        if (depth > 5) throw new Exception("çok fazla yönlendirme");
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(15000);
        c.setReadTimeout(30000);
        c.setInstanceFollowRedirects(true);
        c.setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android) SunGate/1.0");
        int code = c.getResponseCode();
        if (code >= 300 && code < 400 && c.getHeaderField("Location") != null) {
            // http ↔ https arası yönlendirmeyi Java kendisi izlemez
            return download(new URL(new URL(url), c.getHeaderField("Location")).toString(), depth + 1);
        }
        if (code >= 400) throw new Exception("HTTP " + code);
        try (InputStream in = c.getInputStream()) {
            ByteArrayOutputStream bo = new ByteArrayOutputStream();
            byte[] buf = new byte[65536];
            int n;
            while ((n = in.read(buf)) > 0) {
                bo.write(buf, 0, n);
                if (bo.size() > 20 * 1024 * 1024) throw new Exception("liste çok büyük (20 MB üstü)");
            }
            byte[] b = bo.toByteArray();
            // Türkçe listeler bazen Windows-1254: geçerli UTF-8 değilse ona göre çöz
            try {
                return StandardCharsets.UTF_8.newDecoder().decode(java.nio.ByteBuffer.wrap(b)).toString();
            } catch (Exception e) {
                return new String(b, Charset.forName("windows-1254"));
            }
        }
    }
}
