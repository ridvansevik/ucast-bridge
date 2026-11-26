package com.sungate.cast;

import android.content.ContentResolver;
import android.content.Context;
import android.database.Cursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;

import java.io.BufferedReader;
import java.io.FileInputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Telefondaki fotoğraf/video/müziği TV'ye sunan küçük HTTP sunucusu.
 * TV, telefona http://<telefon-IP>:<port>/m/<kimlik> adresinden bağlanıp dosyayı okur.
 * Sarma (HTTP Range) desteklenir: TV'de ileri/geri sarılabilir.
 * Ayrıca 700 karakteri aşan video adresleri için UCast'in /down/ yönlendirmesi.
 */
public final class MediaServer {
    public static final class Item {
        public String token, name, mime; public Uri uri; public long size;
    }

    private static MediaServer instance;
    private final Context ctx;
    private final Map<String, Item> items = Collections.synchronizedMap(new LinkedHashMap<String, Item>(16, 0.75f, true) {
        @Override protected boolean removeEldestEntry(Map.Entry<String, Item> e) { return size() > 300; }
    });
    private final Map<String, String> downs = Collections.synchronizedMap(new LinkedHashMap<String, String>() {
        @Override protected boolean removeEldestEntry(Map.Entry<String, String> e) { return size() > 50; }
    });
    // Sınırlı iş parçacığı: TV aynı anda birkaç bağlantı açar; ağda kötü niyetli/bozuk bir istemci
    // binlerce bağlantı açarsa telefon bellek tüketip çökmesin (fazlası kapatılır)
    private final java.util.concurrent.ThreadPoolExecutor pool = new java.util.concurrent.ThreadPoolExecutor(
            2, 32, 30, java.util.concurrent.TimeUnit.SECONDS, new java.util.concurrent.SynchronousQueue<Runnable>());
    private ServerSocket server;
    private int port;

    private MediaServer(Context c) { ctx = c.getApplicationContext(); }

    public static synchronized MediaServer get(Context c) {
        if (instance == null) instance = new MediaServer(c);
        instance.ensureStarted();
        return instance;
    }

    public int port() { return port; }

    private synchronized void ensureStarted() {
        if (server != null && !server.isClosed()) return;
        for (int p = 8899; p < 8920; p++) {
            try {
                server = new ServerSocket(p);
                port = p;
                break;
            } catch (Exception ignored) { }
        }
        if (server == null) return;
        Thread t = new Thread(() -> {
            while (!server.isClosed()) {
                try {
                    Socket s = server.accept();
                    try { pool.execute(() -> handle(s)); }
                    catch (java.util.concurrent.RejectedExecutionException full) { try { s.close(); } catch (Exception ignored) { } }
                } catch (Exception e) { break; }
            }
        }, "sungate-http");
        t.setDaemon(true);
        t.start();
    }

    /** Seçilen dosyayı sunuma ekler; TV'nin okuyacağı yol: /m/<token> */
    public Item register(Uri uri) {
        synchronized (items) {
            for (Item it : items.values()) if (it.uri.equals(uri)) return it;
        }
        Item it = new Item();
        it.uri = uri;
        it.token = UUID.randomUUID().toString().replace("-", "").substring(0, 16);
        ContentResolver cr = ctx.getContentResolver();
        it.mime = cr.getType(uri);
        it.name = "dosya";
        it.size = -1;
        try (Cursor c = cr.query(uri, new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE}, null, null, null)) {
            if (c != null && c.moveToFirst()) {
                if (!c.isNull(0)) it.name = c.getString(0);
                if (!c.isNull(1)) it.size = c.getLong(1);
            }
        } catch (Exception ignored) { }
        if (it.mime == null) it.mime = guessMime(it.name);
        items.put(it.token, it);
        return it;
    }

    public Item item(String token) { return items.get(token); }

    // ── İnternetteki video için aktarıcı: /r/<token> ──
    // Uydu alıcısı https'i ve http→https yönlendirmesini her zaman açamıyor (ör. archive.org).
    // Telefon videoyu kendisi indirip TV'ye düz http olarak aktarır; ileri/geri sarma (Range) iletilir.
    private final Map<String, String> remotes = Collections.synchronizedMap(new LinkedHashMap<String, String>() {
        @Override protected boolean removeEldestEntry(Map.Entry<String, String> e) { return size() > 30; }
    });

    public String registerRemote(String url) {
        byte[] r = new byte[12];
        new java.security.SecureRandom().nextBytes(r);
        StringBuilder t = new StringBuilder();
        for (byte b : r) t.append(String.format("%02x", b));
        remotes.put(t.toString(), url);
        return "/r/" + t;
    }

    private void relay(String url, String method, String range, OutputStream out) throws Exception {
        active.incrementAndGet();
        lastActivity = System.currentTimeMillis();
        java.net.HttpURLConnection c = null;
        try {
            String u = url;
            for (int hop = 0; ; hop++) { // http ↔ https yönlendirmelerini de izle
                c = (java.net.HttpURLConnection) new java.net.URL(u).openConnection();
                c.setInstanceFollowRedirects(false);
                c.setConnectTimeout(15000);
                c.setReadTimeout(30000);
                c.setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android) SunGate/1.0");
                if (range != null) c.setRequestProperty("Range", range);
                if ("HEAD".equals(method)) c.setRequestMethod("HEAD");
                int code = c.getResponseCode();
                String loc = c.getHeaderField("Location");
                if (code >= 300 && code < 400 && loc != null && hop < 6) { u = new java.net.URL(new java.net.URL(u), loc).toString(); c.disconnect(); continue; }
                break;
            }
            int code = c.getResponseCode();
            if (code >= 400) { status(out, code == 416 ? 416 : 502, code == 416 ? "Range Not Satisfiable" : "Bad Gateway"); return; }
            StringBuilder h = new StringBuilder();
            h.append(code == 206 ? "HTTP/1.1 206 Partial Content\r\n" : "HTTP/1.1 200 OK\r\n");
            String ct = c.getContentType();
            h.append("Content-Type: ").append(ct == null ? "video/mp4" : ct).append("\r\n");
            long len = c.getContentLengthLong();
            if (len >= 0) h.append("Content-Length: ").append(len).append("\r\n");
            String cr = c.getHeaderField("Content-Range");
            if (cr != null) h.append("Content-Range: ").append(cr).append("\r\n");
            h.append("Accept-Ranges: bytes\r\nConnection: close\r\n\r\n");
            out.write(h.toString().getBytes(StandardCharsets.ISO_8859_1));
            if ("HEAD".equals(method)) { out.flush(); return; }
            try (InputStream in = c.getInputStream()) {
                byte[] buf = new byte[128 * 1024];
                int n;
                while ((n = in.read(buf)) > 0) { out.write(buf, 0, n); lastActivity = System.currentTimeMillis(); }
                out.flush();
            }
        } finally {
            if (c != null) c.disconnect();
            active.decrementAndGet();
            lastActivity = System.currentTimeMillis();
        }
    }

    /** Uzun adres için /down/<token>: TV bu adresten {"url": ...} okur */
    public String registerDown(String url) {
        String token = Integer.toHexString(url.hashCode()) + Long.toHexString(System.nanoTime() & 0xffffff);
        downs.put(token, url);
        return "/down/" + token;
    }

    static String guessMime(String name) {
        String n = name.toLowerCase();
        if (n.endsWith(".jpg") || n.endsWith(".jpeg")) return "image/jpeg";
        if (n.endsWith(".png")) return "image/png";
        if (n.endsWith(".gif")) return "image/gif";
        if (n.endsWith(".webp")) return "image/webp";
        if (n.endsWith(".mp4") || n.endsWith(".m4v")) return "video/mp4";
        if (n.endsWith(".mkv")) return "video/x-matroska";
        if (n.endsWith(".mov")) return "video/quicktime";
        if (n.endsWith(".ts")) return "video/mp2t";
        if (n.endsWith(".mp3")) return "audio/mpeg";
        if (n.endsWith(".m4a") || n.endsWith(".aac")) return "audio/mp4";
        return "application/octet-stream";
    }

    private static final Pattern RANGE = Pattern.compile("bytes=(\\d*)-(\\d*)");

    private void handle(Socket s) {
        try (Socket sock = s) {
            sock.setSoTimeout(30000);
            // Sadece ev ağından (TV, bilgisayar): telefon mobil veride / ortak ağda iken dışarıdan gelen bağlantı reddedilir
            java.net.InetAddress ra = sock.getInetAddress();
            if (ra == null || !(ra.isSiteLocalAddress() || ra.isLoopbackAddress() || ra.isLinkLocalAddress())) return;
            InputStream in = sock.getInputStream();
            BufferedReader r = new BufferedReader(new InputStreamReader(in, StandardCharsets.ISO_8859_1));
            String line = r.readLine();
            if (line == null) return;
            String[] parts = line.split(" ");
            if (parts.length < 2) return;
            String method = parts[0], path = parts[1];
            String range = null;
            String h;
            while ((h = r.readLine()) != null && !h.isEmpty()) {
                int c = h.indexOf(':');
                if (c > 0 && h.substring(0, c).trim().equalsIgnoreCase("range")) range = h.substring(c + 1).trim();
            }
            OutputStream out = sock.getOutputStream();
            if (path.startsWith("/down/")) {
                String url = downs.get(path.substring(6));
                if (url == null) { status(out, 404, "Not Found"); return; }
                byte[] body = ("{\"url\":" + Ucast.quote(url) + "}").getBytes(StandardCharsets.UTF_8);
                out.write(("HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: " + body.length + "\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.ISO_8859_1));
                if (!"HEAD".equals(method)) out.write(body);
                out.flush();
                return;
            }
            if (path.startsWith("/r/")) {
                String target = remotes.get(path.substring(3).split("[/?]")[0]);
                if (target == null) { status(out, 404, "Not Found"); return; }
                sock.setSoTimeout(0);
                relay(target, method, range, out);
                return;
            }
            if (path.startsWith("/live/")) {
                if (!MirrorHub.validPath(path)) { status(out, 404, "Not Found"); return; }
                sock.setSoTimeout(0); MirrorHub.serve(method, sock); return;
            }
            if (!path.startsWith("/m/")) { status(out, 404, "Not Found"); return; }
            String token = path.substring(3);
            int q = token.indexOf('?'); if (q >= 0) token = token.substring(0, q);
            int slash = token.indexOf('/'); if (slash >= 0) token = token.substring(0, slash); // /m/<token>/dosya.mp4
            Item it = items.get(token);
            if (it == null) { status(out, 404, "Not Found"); return; }
            if (optimizeImages() && isPhoto(it)) {
                byte[] jpg = photo(it);
                if (jpg != null) { serveBytes(jpg, "image/jpeg", method, out); return; }
            }
            serve(it, method, range, out);
        } catch (Exception ignored) {
            // TV sararken / durdururken bağlantıyı keser: normal
        }
    }

    private void status(OutputStream out, int code, String msg) throws Exception {
        out.write(("HTTP/1.1 " + code + " " + msg + "\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.ISO_8859_1));
        out.flush();
    }

    // ── Fotoğraflar TV için hazırlanır ──
    // Telefon fotoğrafları 12–200 MP, bazen HEIC; yan çekilenler EXIF etiketiyle "döndürülür".
    // Uydu alıcısı bunları ya hiç açamıyor ya da yan / çok yavaş gösteriyor. Bu yüzden
    // fotoğraf telefon üzerinde 1920×1080'e sığacak şekilde küçültülür, doğru yöne çevrilir
    // ve JPEG olarak verilir. Son birkaç fotoğraf bellekte tutulur (slayt geri / ileri hızlı olsun).
    private final Map<String, byte[]> photoCache = Collections.synchronizedMap(new LinkedHashMap<String, byte[]>(8, 0.75f, true) {
        @Override protected boolean removeEldestEntry(Map.Entry<String, byte[]> e) { return size() > 6; }
    });

    boolean optimizeImages() { return ctx.getSharedPreferences("sungate", Context.MODE_PRIVATE).getBoolean("imgOptimize", true); }

    static boolean isPhoto(Item it) { return it.mime != null && it.mime.startsWith("image/") && !it.mime.equals("image/gif"); }

    /** Slaytta sıradaki fotoğrafı önceden hazırla */
    public void prefetch(final Item it) {
        if (it == null || !isPhoto(it) || !optimizeImages() || photoCache.containsKey(it.token)) return;
        pool.execute(() -> photo(it));
    }

    byte[] photo(Item it) {
        byte[] b = photoCache.get(it.token);
        if (b != null) return b;
        synchronized (it) { // aynı fotoğrafı TV iki kez isterse iki kez çözme
            b = photoCache.get(it.token);
            if (b != null) return b;
            try {
                android.graphics.Bitmap bm = decodePhoto(it, 1920, 1080);
                if (bm == null) return null;
                java.io.ByteArrayOutputStream bo = new java.io.ByteArrayOutputStream();
                bm.compress(android.graphics.Bitmap.CompressFormat.JPEG, 88, bo);
                bm.recycle();
                b = bo.toByteArray();
                photoCache.put(it.token, b);
                return b;
            } catch (Throwable e) { // OutOfMemory dahil: asıl dosyayı ver
                return null;
            }
        }
    }

    private android.graphics.Bitmap decodePhoto(Item it, int maxW, int maxH) throws Exception {
        android.content.ContentResolver cr = ctx.getContentResolver();
        if (android.os.Build.VERSION.SDK_INT >= 28) {
            // ImageDecoder: HEIC'i de açar, EXIF yönünü kendisi uygular
            android.graphics.ImageDecoder.Source src = android.graphics.ImageDecoder.createSource(cr, it.uri);
            return android.graphics.ImageDecoder.decodeBitmap(src, (dec, info, s) -> {
                int w = info.getSize().getWidth(), h = info.getSize().getHeight();
                double f = Math.min(1.0, Math.min((double) maxW / w, (double) maxH / h));
                // dikey fotoğraf: TV yatay; yüksekliği 1080'e sığdır
                dec.setTargetSize(Math.max(1, (int) Math.round(w * f)), Math.max(1, (int) Math.round(h * f)));
                dec.setAllocator(android.graphics.ImageDecoder.ALLOCATOR_SOFTWARE);
            });
        }
        int orientation = android.media.ExifInterface.ORIENTATION_NORMAL;
        try (InputStream in = cr.openInputStream(it.uri)) {
            if (in != null) orientation = new android.media.ExifInterface(in).getAttributeInt(android.media.ExifInterface.TAG_ORIENTATION, orientation);
        } catch (Exception ignored) { }
        boolean swap = orientation == android.media.ExifInterface.ORIENTATION_ROTATE_90 || orientation == android.media.ExifInterface.ORIENTATION_ROTATE_270;
        android.graphics.BitmapFactory.Options o = new android.graphics.BitmapFactory.Options();
        o.inJustDecodeBounds = true;
        try (InputStream in = cr.openInputStream(it.uri)) { android.graphics.BitmapFactory.decodeStream(in, null, o); }
        int w = swap ? o.outHeight : o.outWidth, h = swap ? o.outWidth : o.outHeight;
        if (w <= 0 || h <= 0) return null;
        int sample = 1;
        while (w / (sample * 2) >= maxW || h / (sample * 2) >= maxH) sample *= 2;
        android.graphics.BitmapFactory.Options d = new android.graphics.BitmapFactory.Options();
        d.inSampleSize = sample;
        android.graphics.Bitmap bm;
        try (InputStream in = cr.openInputStream(it.uri)) { bm = android.graphics.BitmapFactory.decodeStream(in, null, d); }
        if (bm == null) return null;
        android.graphics.Matrix m = new android.graphics.Matrix();
        if (orientation == android.media.ExifInterface.ORIENTATION_ROTATE_90) m.postRotate(90);
        else if (orientation == android.media.ExifInterface.ORIENTATION_ROTATE_180) m.postRotate(180);
        else if (orientation == android.media.ExifInterface.ORIENTATION_ROTATE_270) m.postRotate(270);
        int bw = swap ? bm.getHeight() : bm.getWidth(), bh = swap ? bm.getWidth() : bm.getHeight();
        float f = Math.min(1f, Math.min((float) maxW / bw, (float) maxH / bh));
        m.postScale(f, f);
        android.graphics.Bitmap out = android.graphics.Bitmap.createBitmap(bm, 0, 0, bm.getWidth(), bm.getHeight(), m, true);
        if (out != bm) bm.recycle();
        return out;
    }

    private void serveBytes(byte[] body, String mime, String method, OutputStream out) throws Exception {
        active.incrementAndGet();
        try {
            out.write(("HTTP/1.1 200 OK\r\nContent-Type: " + mime + "\r\nContent-Length: " + body.length + "\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.ISO_8859_1));
            if (!"HEAD".equals(method)) out.write(body);
            out.flush();
        } finally {
            active.decrementAndGet();
            lastActivity = System.currentTimeMillis();
        }
    }

    /** Son HTTP etkinliği (TV dosya okuyor mu?) — boşta kalan yayın hizmeti kendini kapatsın diye */
    private volatile long lastActivity = 0;
    private final java.util.concurrent.atomic.AtomicInteger active = new java.util.concurrent.atomic.AtomicInteger();
    public long idleMillis() { return active.get() > 0 ? 0 : System.currentTimeMillis() - lastActivity; }

    private void serve(Item it, String method, String range, OutputStream out) throws Exception {
        // ParcelFileDescriptor + gerçek dosya boyutu: AssetFileDescriptor akışı bazı Android
        // sürümlerinde uzunluğu int'e çevirir; 2 GB üstü filmler hiç okunamayabilir.
        active.incrementAndGet();
        lastActivity = System.currentTimeMillis();
        try (ParcelFileDescriptor pfd = ctx.getContentResolver().openFileDescriptor(it.uri, "r")) {
            if (pfd == null) { status(out, 404, "Not Found"); return; }
            long total = pfd.getStatSize() >= 0 ? pfd.getStatSize() : it.size;
            long start = 0, end = total - 1;
            boolean partial = false;
            if (range != null && total > 0) {
                Matcher m = RANGE.matcher(range);
                if (m.find()) {
                    if (!m.group(1).isEmpty()) start = Long.parseLong(m.group(1));
                    if (!m.group(2).isEmpty()) end = Math.min(Long.parseLong(m.group(2)), total - 1);
                    if (m.group(1).isEmpty() && !m.group(2).isEmpty()) { start = Math.max(0, total - Long.parseLong(m.group(2))); end = total - 1; }
                    if (start > end || start >= total) {
                        out.write(("HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */" + total + "\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.ISO_8859_1));
                        return;
                    }
                    partial = true;
                }
            }
            StringBuilder hdr = new StringBuilder();
            hdr.append(partial ? "HTTP/1.1 206 Partial Content\r\n" : "HTTP/1.1 200 OK\r\n");
            hdr.append("Content-Type: ").append(it.mime).append("\r\n");
            hdr.append("Accept-Ranges: bytes\r\n");
            if (total >= 0) hdr.append("Content-Length: ").append(end - start + 1).append("\r\n");
            if (partial) hdr.append("Content-Range: bytes ").append(start).append('-').append(end).append('/').append(total).append("\r\n");
            hdr.append("transferMode.dlna.org: Streaming\r\nConnection: close\r\n\r\n");
            out.write(hdr.toString().getBytes(StandardCharsets.ISO_8859_1));
            if ("HEAD".equals(method)) { out.flush(); return; }
            try (FileInputStream fis = new FileInputStream(pfd.getFileDescriptor())) {
                FileChannel ch = fis.getChannel();
                if (start > 0) ch.position(start);
                byte[] buf = new byte[256 * 1024];
                long left = total >= 0 ? end - start + 1 : Long.MAX_VALUE;
                int n;
                while (left > 0 && (n = fis.read(buf, 0, (int) Math.min(buf.length, left))) > 0) {
                    out.write(buf, 0, n);
                    left -= n;
                    lastActivity = System.currentTimeMillis();
                }
                out.flush();
            }
        } finally {
            active.decrementAndGet();
            lastActivity = System.currentTimeMillis();
        }
    }
}
