package com.sungate.cast;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Bundle;
import android.text.InputType;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.InputStream;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Uygulama içi tarayıcı: bilgisayardaki Chrome eklentisinin telefondaki karşılığı.
 *
 * Site telefonda açılır, video sayfada başlatılır; tarayıcının yaptığı bütün istekler (sayfanın içindeki
 * oynatıcılar dahil) izlenir, video adresleri eklentideki kurallarla (VideoDetect) tanınır. "TV'de aç"
 * denince en olası video, o siteye ait çerez ve Referer bilgisiyle bilgisayardaki SunGate'e gönderilir;
 * bilgisayar uykudaysa önce uyandırılır. Video izlenilen dakikadan devam eder.
 */
public class BrowserActivity extends Activity {
    private static final String HOME = "sungate:home";
    private static final int ACCENT = 0xFFFF8A3D, BG = 0xFF0F1115, BAR = 0xFF181B22, TEXT = 0xFFE8EAF0, MUTED = 0xFF9AA0AE;

    private SharedPreferences prefs;
    private WebView web;
    private EditText urlBar;
    private ProgressBar progress;
    private LinearLayout castBar;
    private TextView castInfo;
    private Button castBtn;
    private FrameLayout root;
    private View fullView;
    private WebChromeClient.CustomViewCallback fullCallback;
    private String hook = "";

    // Bu sayfada bulunanlar (sayfa değişince silinir). Arka plan iş parçacıklarından da yazılır.
    private final Object lock = new Object();
    private final List<VideoDetect.Item> items = new ArrayList<>();
    private final Map<String, String> subs = new LinkedHashMap<>(); // adres → metin
    private volatile String pageUrl = "";
    private volatile String pageTitle = "";
    private volatile String lastFrame = "";
    private volatile String drm = "";
    private volatile String userAgent = "";

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        prefs = getSharedPreferences("sungate", MODE_PRIVATE);
        try (InputStream in = getAssets().open("browser-hook.js")) { hook = PcLink.read(in); } catch (Exception ignored) { }
        buildUi();
        String start = getIntent().getStringExtra("url");
        if (start != null && !start.isEmpty()) go(start); else showHome();
    }

    // ─── Arayüz ───

    private int dp(int v) { return Math.round(v * getResources().getDisplayMetrics().density); }

    private Button button(String text, boolean accent) {
        Button btn = new Button(this);
        btn.setText(text);
        btn.setAllCaps(false);
        btn.setTextColor(accent ? Color.BLACK : TEXT);
        btn.setTextSize(15);
        GradientDrawable g = new GradientDrawable();
        g.setCornerRadius(dp(10));
        g.setColor(accent ? ACCENT : 0xFF262A33);
        btn.setBackground(g);
        btn.setPadding(dp(14), 0, dp(14), 0);
        btn.setMinHeight(dp(42));
        btn.setMinimumHeight(dp(42));
        return btn;
    }

    private void buildUi() {
        getWindow().setStatusBarColor(BAR);
        root = new FrameLayout(this);
        LinearLayout col = new LinearLayout(this);
        col.setOrientation(LinearLayout.VERTICAL);
        col.setBackgroundColor(BG);

        LinearLayout top = new LinearLayout(this);
        top.setOrientation(LinearLayout.HORIZONTAL);
        top.setGravity(Gravity.CENTER_VERTICAL);
        top.setBackgroundColor(BAR);
        top.setPadding(dp(6), dp(6), dp(6), dp(6));

        Button close = button("✕", false);
        close.setOnClickListener(v -> finish());
        top.addView(close, new LinearLayout.LayoutParams(dp(44), dp(42)));

        urlBar = new EditText(this);
        urlBar.setSingleLine(true);
        urlBar.setHint("Site adresi ya da arama");
        urlBar.setHintTextColor(MUTED);
        urlBar.setTextColor(TEXT);
        urlBar.setTextSize(15);
        urlBar.setInputType(InputType.TYPE_TEXT_VARIATION_URI);
        urlBar.setImeOptions(EditorInfo.IME_ACTION_GO);
        urlBar.setSelectAllOnFocus(true);
        GradientDrawable ug = new GradientDrawable();
        ug.setCornerRadius(dp(10));
        ug.setColor(0xFF0F1115);
        urlBar.setBackground(ug);
        urlBar.setPadding(dp(12), 0, dp(12), 0);
        urlBar.setOnEditorActionListener((v, id, e) -> {
            if (id == EditorInfo.IME_ACTION_GO || (e != null && e.getKeyCode() == KeyEvent.KEYCODE_ENTER && e.getAction() == KeyEvent.ACTION_DOWN)) {
                go(urlBar.getText().toString());
                hideKeyboard();
                return true;
            }
            return false;
        });
        LinearLayout.LayoutParams ulp = new LinearLayout.LayoutParams(0, dp(42), 1);
        ulp.setMargins(dp(6), 0, dp(6), 0);
        top.addView(urlBar, ulp);

        Button tv = button("📺 TV", true);
        tv.setOnClickListener(v -> castChooser());
        top.addView(tv, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(42)));
        col.addView(top, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        progress = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progress.setMax(100);
        progress.setVisibility(View.GONE);
        col.addView(progress, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(3)));

        web = new WebView(this);
        setupWeb();
        col.addView(web, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));

        castBar = new LinearLayout(this);
        castBar.setOrientation(LinearLayout.HORIZONTAL);
        castBar.setGravity(Gravity.CENTER_VERTICAL);
        castBar.setBackgroundColor(BAR);
        castBar.setPadding(dp(12), dp(8), dp(8), dp(8));
        castInfo = new TextView(this);
        castInfo.setTextColor(TEXT);
        castInfo.setTextSize(14);
        castBar.addView(castInfo, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        castBtn = button("TV'de aç", true);
        castBtn.setOnClickListener(v -> castChooser());
        castBar.addView(castBtn, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(42)));
        castBar.setVisibility(View.GONE);
        col.addView(castBar, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        root.addView(col);
        setContentView(root);
    }

    private void hideKeyboard() {
        try { ((InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE)).hideSoftInputFromWindow(urlBar.getWindowToken(), 0); } catch (Exception ignored) { }
        web.requestFocus();
    }

    private void setupWeb() {
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setBuiltInZoomControls(true);
        s.setDisplayZoomControls(false);
        // Açılır pencereler (reklam sekmeleri) engellenir
        s.setSupportMultipleWindows(true);
        s.setJavaScriptCanOpenWindowsAutomatically(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        // Bazı siteler "WebView" yazan tarayıcıya video vermiyor: sıradan mobil Chrome gibi görün
        String ua = s.getUserAgentString().replace("; wv)", ")").replaceAll("Version/\\d+\\.\\d+ ", "");
        s.setUserAgentString(ua);
        userAgent = ua;
        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, true);
        web.setBackgroundColor(BG);
        web.addJavascriptInterface(new Hook(), "SGB");

        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
                String u = r.getUrl().toString();
                // Reklamların uygulama mağazasına / başka uygulamaya atması engellenir
                return !(u.startsWith("http://") || u.startsWith("https://"));
            }

            @Override public void onPageStarted(WebView v, String url, Bitmap fav) {
                if (!samePage(url, pageUrl)) resetPage(url);
                pageUrl = url;
                if (url.startsWith("http")) urlBar.setText(url);
                v.evaluateJavascript(hook, null);
                updateBar();
            }

            @Override public void onPageFinished(WebView v, String url) {
                pageUrl = url;
                pageTitle = v.getTitle() == null ? "" : v.getTitle();
                v.evaluateJavascript(hook, null);
                if (url.startsWith("http")) remember(url, pageTitle);
                updateBar();
            }

            @Override public void doUpdateVisitedHistory(WebView v, String url, boolean reload) {
                // Tek sayfalık sitelerde (adres değişir, sayfa yüklenmez) eski bulunanlar silinir
                if (!samePage(url, pageUrl)) { resetPage(url); updateBar(); }
                pageUrl = url;
                if (url.startsWith("http")) urlBar.setText(url);
            }

            @Override public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest r) {
                try { observe(r); } catch (Exception ignored) { }
                return null; // istek değiştirilmez, sadece izlenir
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override public void onProgressChanged(WebView v, int p) {
                progress.setProgress(p);
                progress.setVisibility(p < 100 ? View.VISIBLE : View.GONE);
            }

            @Override public void onReceivedTitle(WebView v, String title) { pageTitle = title == null ? "" : title; }

            @Override public boolean onCreateWindow(WebView v, boolean dialog, boolean user, android.os.Message m) { return false; }

            // Tam ekran video
            @Override public void onShowCustomView(View view, CustomViewCallback cb) {
                if (fullView != null) { cb.onCustomViewHidden(); return; }
                fullView = view;
                fullCallback = cb;
                root.addView(view, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
            }

            @Override public void onHideCustomView() { exitFull(); }
        });
    }

    private void exitFull() {
        if (fullView == null) return;
        root.removeView(fullView);
        fullView = null;
        if (fullCallback != null) fullCallback.onCustomViewHidden();
        fullCallback = null;
    }

    private static boolean samePage(String a, String b) {
        return String.valueOf(a).split("#")[0].equals(String.valueOf(b).split("#")[0]);
    }

    private void resetPage(String url) {
        synchronized (lock) { items.clear(); subs.clear(); }
        drm = "";
        lastFrame = "";
    }

    // ─── Ağ izleme ───

    private void observe(WebResourceRequest r) {
        String url = r.getUrl().toString();
        Map<String, String> h = r.getRequestHeaders();
        String accept = h == null ? "" : String.valueOf(h.get("Accept"));
        // Sayfanın içindeki oynatıcı penceresi (iframe): videoyu o istediği için Referer o olur
        if (!r.isForMainFrame() && accept.contains("text/html")) { lastFrame = url; return; }
        String kind = VideoDetect.classifyUrl(url);
        if (kind == null || "seg".equals(kind)) return;
        String ref = h == null ? null : h.get("Referer");
        if (ref == null) ref = h == null ? null : h.get("referer");
        add(url, kind, ref != null ? ref : !lastFrame.isEmpty() ? lastFrame : pageUrl, 0);
    }

    private void add(String url, String kind, String referer, int duration) {
        synchronized (lock) {
            if ("sub".equals(kind)) { if (!subs.containsKey(url) && subs.size() < 20) subs.put(url, ""); return; }
            for (VideoDetect.Item it : items) {
                if (it.url.equals(url)) { it.hits++; if (duration > 0) it.duration = duration; return; }
            }
            VideoDetect.Item it = new VideoDetect.Item(url, kind, System.currentTimeMillis());
            it.referer = referer == null ? "" : referer;
            it.duration = duration;
            items.add(it);
            if (items.size() > 40) items.remove(0);
        }
        runOnUiThread(this::updateBar);
    }

    /** Sayfadaki izleyicinin bildirdikleri (JavaScript → Java; sayfanın içindeki oynatıcılar dahil) */
    final class Hook {
        @JavascriptInterface public void found(String url, String kind, int duration, boolean master) {
            if (url == null || !url.matches("(?i)^https?://.+")) return;
            if (!"hls".equals(kind) && !"dash".equals(kind)) return;
            if (VideoDetect.AD.matcher(url).find()) return;
            add(url, kind, !lastFrame.isEmpty() ? lastFrame : pageUrl, Math.max(0, duration));
        }

        @JavascriptInterface public void sub(String url, String text) {
            if (url == null || text == null || text.length() > 2_500_000) return;
            synchronized (lock) {
                subs.remove(url);
                subs.put(url, text);
                if (subs.size() > 20) subs.remove(subs.keySet().iterator().next());
            }
        }

        @JavascriptInterface public void drm(String ks) { drm = ks == null ? "drm" : ks; runOnUiThread(BrowserActivity.this::updateBar); }
    }

    private List<VideoDetect.Item> ranked() {
        synchronized (lock) {
            List<VideoDetect.Item> good = new ArrayList<>();
            for (VideoDetect.Item it : VideoDetect.rank(items)) if (VideoDetect.score(it) > 0) good.add(it);
            return good;
        }
    }

    private void updateBar() {
        List<VideoDetect.Item> r = ranked();
        boolean page = VideoDetect.isYtdlpPage(pageUrl);
        if (!drm.isEmpty() && r.isEmpty()) {
            castInfo.setText("🔒 Bu video kopya korumalı (DRM): TV'ye gönderilemez.");
            castBtn.setVisibility(View.GONE);
            castBar.setVisibility(View.VISIBLE);
        } else if (!r.isEmpty()) {
            castInfo.setText(r.size() == 1 ? "🎬 Video bulundu" : "🎬 " + r.size() + " video bulundu");
            castBtn.setText("TV'de aç");
            castBtn.setVisibility(View.VISIBLE);
            castBar.setVisibility(View.VISIBLE);
        } else if (page) {
            castInfo.setText("Bu sayfa doğrudan TV'de açılabilir.");
            castBtn.setText("TV'de aç");
            castBtn.setVisibility(View.VISIBLE);
            castBar.setVisibility(View.VISIBLE);
        } else {
            castBar.setVisibility(View.GONE);
        }
    }

    // ─── TV'ye gönderme ───

    private static String label(VideoDetect.Item it) {
        String kind = "hls".equals(it.kind) ? "Yayın listesi" : "dash".equals(it.kind) ? "DASH" : "Dosya";
        String name = it.url.replaceAll("[?#].*$", "");
        name = name.substring(name.lastIndexOf('/') + 1);
        if (name.length() > 40) name = name.substring(0, 40) + "…";
        String dur = it.duration > 0 ? " · " + (it.duration / 60) + " dk" : "";
        return kind + dur + " · " + VideoDetect.host(it.url) + "\n" + name;
    }

    private void castChooser() {
        if (!pageUrl.startsWith("http")) { Toast.makeText(this, "Önce bir site açın.", Toast.LENGTH_SHORT).show(); return; }
        final List<VideoDetect.Item> r = ranked();
        if (r.isEmpty()) {
            if (!drm.isEmpty()) { Toast.makeText(this, "Bu video kopya korumalı (DRM): TV'ye gönderilemez.", Toast.LENGTH_LONG).show(); return; }
            // Video yakalanmadı: sayfanın kendisi gönderilir (bilgisayar yt-dlp / görünmez tarayıcıyla çözer)
            if (!VideoDetect.isYtdlpPage(pageUrl)) Toast.makeText(this, "Sayfada video yakalanmadı: sayfayı bilgisayar çözmeye çalışacak. Önce videoyu sayfada başlatmak daha iyi sonuç verir.", Toast.LENGTH_LONG).show();
            cast(null);
            return;
        }
        if (r.size() == 1) { cast(r.get(0)); return; }
        String[] names = new String[r.size() + 1];
        for (int i = 0; i < r.size(); i++) names[i] = (i == 0 ? "⭐ " : "") + label(r.get(i));
        names[r.size()] = "🌐 Sayfanın kendisini gönder (bilgisayar çözsün)";
        new AlertDialog.Builder(this)
            .setTitle("Hangi video?")
            .setItems(names, (d, which) -> cast(which < r.size() ? r.get(which) : null))
            .setNegativeButton("Vazgeç", null)
            .show();
    }

    /** Sayfadaki videonun dakikası; videoyu bulup gönder */
    private void cast(final VideoDetect.Item it) {
        final String js = "(function(){try{var v=[].slice.call(document.querySelectorAll('video')).sort(function(a,b){return (b.duration||0)-(a.duration||0)})[0];"
            + "return v?[v.currentTime||0,isFinite(v.duration)?v.duration:0]:null}catch(e){return null}})()";
        web.evaluateJavascript(js, (res) -> {
            double pos = 0, dur = 0;
            try { JSONArray a = new JSONArray(res); pos = a.optDouble(0, 0); dur = a.optDouble(1, 0); } catch (Exception ignored) { }
            send(it, pos, dur);
        });
    }

    private void send(final VideoDetect.Item it, double pos, double dur) {
        final String pc = prefs.getString("pcUrl", "");
        if (pc.isEmpty()) {
            new AlertDialog.Builder(this).setTitle("Bilgisayar paneli bulunamadı")
                .setMessage("Siteden video göndermek için bilgisayardaki SunGate gerekiyor. Ana ekranda TV sekmesi › Bilgisayar paneli › \"Ağda ara\".")
                .setPositiveButton("Tamam", null).show();
            return;
        }
        final String title = VideoDetect.cleanTitle(pageTitle);
        final int startAt = pos > 30 && (dur <= 0 || pos < dur - 60) ? (int) Math.floor(pos) - 3 : 0;
        final String page = pageUrl;
        final String sub = pickSub();
        final JSONObject headers = hostHeaders(it, page);
        castBtn.setEnabled(false);
        castInfo.setText("Gönderiliyor…");
        castBar.setVisibility(View.VISIBLE);
        new Thread(() -> {
            String err = null;
            try {
                if (!PcLink.ensureAwake(prefs, pc, m -> runOnUiThread(() -> castInfo.setText(m)))) err = PcLink.unreachable(prefs);
                else {
                    runOnUiThread(() -> castInfo.setText(it == null ? "Bilgisayar sayfayı çözüyor (20–60 sn)…" : "Bilgisayar videoyu TV için hazırlıyor…"));
                    JSONObject body = new JSONObject().put("title", title).put("useFfmpeg", true).put("browserHeaders", headers);
                    if (it != null) {
                        body.put("videoUrl", it.url).put("streamType", "file".equals(it.kind) ? "file" : it.kind)
                            .put("referer", it.referer.isEmpty() ? page : it.referer);
                        int d = it.duration > 0 ? it.duration : (int) dur;
                        if (d > 0) body.put("duration", d);
                        if (sub != null) body.put("subtitleData", sub);
                    } else {
                        body.put("videoUrl", page).put("streamType", "page").put("referer", page);
                    }
                    if (startAt > 0) body.put("startTime", startAt);
                    String tv = TvLink.resolveTv(BrowserActivity.this);
                    if (tv != null && !tv.isEmpty()) body.put("tvIp", tv);
                    JSONObject r = new JSONObject(PcLink.post(pc + "/api/cast", body.toString(), 180000));
                    if (!r.optBoolean("success")) err = PcLink.errorText(r);
                }
            } catch (Exception e) {
                err = "Bilgisayara ulaşılamadı: " + e.getMessage();
            }
            final String fe = err;
            runOnUiThread(() -> {
                castBtn.setEnabled(true);
                updateBar();
                if (fe == null) {
                    // Sayfadaki video durdurulur: TV kendi akışını oynatır
                    web.evaluateJavascript("[].forEach.call(document.querySelectorAll('video,audio'),function(v){try{v.pause()}catch(e){}})", null);
                    Toast.makeText(this, "TV'de açılıyor: " + title + (startAt > 0 ? " (" + (startAt / 60) + ". dakikadan)" : ""), Toast.LENGTH_LONG).show();
                } else {
                    new AlertDialog.Builder(this).setTitle("TV'de açılamadı").setMessage(fe).setPositiveButton("Tamam", null).show();
                }
            });
        }).start();
    }

    /** Oynatıcının indirdiği Türkçe altyazı (en uzunu); yoksa null */
    private String pickSub() {
        synchronized (lock) {
            String best = null;
            for (String t : subs.values()) {
                if (t == null || t.isEmpty() || !VideoDetect.isTurkishText(t)) continue;
                if (best == null || t.length() > best.length()) best = t;
            }
            return best;
        }
    }

    /**
     * Sunucunun videoyu isterken göndermesi gereken çerez / Referer / tarayıcı adı, alan adına göre
     * (eklentideki browserHeaders ile aynı biçim).
     */
    private JSONObject hostHeaders(VideoDetect.Item chosen, String page) {
        JSONObject out = new JSONObject();
        List<String> urls = new ArrayList<>();
        urls.add(page);
        synchronized (lock) { for (VideoDetect.Item it : items) urls.add(it.url); }
        CookieManager cm = CookieManager.getInstance();
        for (String u : urls) {
            String h = VideoDetect.host(u);
            if (h.isEmpty() || out.has(h)) continue;
            try {
                JSONObject o = new JSONObject().put("user-agent", userAgent);
                String c = cm.getCookie(u);
                if (c != null && !c.isEmpty()) o.put("cookie", c);
                String ref = chosen != null && chosen.url.equals(u) && !chosen.referer.isEmpty() ? chosen.referer : page;
                o.put("referer", ref);
                Uri ru = Uri.parse(ref);
                if (ru.getScheme() != null && ru.getHost() != null && !h.equals(ru.getHost())) o.put("origin", ru.getScheme() + "://" + ru.getHost());
                out.put(h, o);
            } catch (Exception ignored) { }
            if (out.length() >= 12) break;
        }
        return out;
    }

    // ─── Gezinme ───

    private void go(String input) {
        String s = input == null ? "" : input.trim();
        if (s.isEmpty()) return;
        String url;
        if (s.matches("(?i)^https?://\\S+$")) url = s;
        else if (!s.contains(" ") && s.matches("^[^\\s/]+\\.[a-zA-Z]{2,}(/.*)?$")) url = "https://" + s;
        else {
            try { url = "https://www.google.com/search?q=" + URLEncoder.encode(s, "UTF-8"); } catch (Exception e) { return; }
        }
        web.loadUrl(url);
    }

    /** Son girilen siteler (başlangıç sayfasında listelenir) */
    private void remember(String url, String title) {
        try {
            Uri u = Uri.parse(url);
            String origin = u.getScheme() + "://" + u.getHost();
            if (u.getHost() == null || u.getHost().contains("google.")) return;
            JSONArray old = new JSONArray(prefs.getString("browserRecent", "[]"));
            JSONArray now = new JSONArray();
            String name = u.getHost().replaceFirst("^www\\.", "");
            now.put(new JSONObject().put("u", origin + "/").put("n", name));
            for (int i = 0; i < old.length() && now.length() < 12; i++) {
                JSONObject o = old.optJSONObject(i);
                if (o != null && !o.optString("u").equals(origin + "/")) now.put(o);
            }
            prefs.edit().putString("browserRecent", now.toString()).apply();
        } catch (Exception ignored) { }
    }

    private static String esc(String s) {
        return String.valueOf(s).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\"", "&quot;");
    }

    private void showHome() {
        StringBuilder li = new StringBuilder();
        try {
            JSONArray a = new JSONArray(prefs.getString("browserRecent", "[]"));
            for (int i = 0; i < a.length(); i++) {
                JSONObject o = a.getJSONObject(i);
                li.append("<a href=\"").append(esc(o.optString("u"))).append("\">").append(esc(o.optString("n"))).append("</a>");
            }
        } catch (Exception ignored) { }
        String html = "<!doctype html><meta name=viewport content='width=device-width,initial-scale=1'><style>"
            + "body{background:#0f1115;color:#e8eaf0;font:15px system-ui,sans-serif;margin:0;padding:20px}h1{font-size:20px;margin:6px 0 4px}"
            + "p{color:#9aa0ae;line-height:1.5}a{display:block;padding:14px 16px;margin:8px 0;background:#181b22;border-radius:12px;color:#e8eaf0;text-decoration:none}"
            + "ol{color:#9aa0ae;padding-left:20px;line-height:1.6}</style>"
            + "<h1>📺 SunGate tarayıcısı</h1><ol><li>Yukarıya site adresini ya da aranacak şeyi yazın.</li>"
            + "<li>Videoyu sayfada başlatın.</li><li>Altta çıkan <b>TV'de aç</b>'a basın.</li></ol>"
            + "<p>Video, izlediğiniz dakikadan TV'de devam eder. Bilgisayar uykudaysa uyandırılır.</p>"
            + (li.length() > 0 ? "<h1>Son siteler</h1>" + li : "");
        pageUrl = HOME;
        urlBar.setText("");
        web.loadDataWithBaseURL(null, html, "text/html", "utf-8", null);
    }

    @Override
    public void onBackPressed() {
        if (fullView != null) { exitFull(); return; }
        if (web.canGoBack()) { web.goBack(); return; }
        super.onBackPressed();
    }

    @Override protected void onPause() { super.onPause(); web.onPause(); CookieManager.getInstance().flush(); }
    @Override protected void onResume() { super.onResume(); web.onResume(); }

    @Override
    protected void onDestroy() {
        try { web.stopLoading(); web.destroy(); } catch (Exception ignored) { }
        super.onDestroy();
    }
}
