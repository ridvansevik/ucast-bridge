package com.sungate.cast;

import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.TimeUnit;

/**
 * Ekran yansıtma yayınının dağıtımı: kodlayıcıdan gelen TS parçaları, bağlı her TV'ye
 * ayrı kuyrukla gönderilir. Yavaş bağlantı kodlayıcıyı bekletmez; kuyruğu taşan istemci düşer
 * (TV yeniden bağlanırsa sıradaki anahtar kareden devam eder).
 * TV'nin okuduğu adres: http://<telefon>:<port>/live/<rastgele>.ts
 */
final class MirrorHub {
    private MirrorHub() { }

    /**
     * Yayın adresi her yansıtmada rastgele: /live/<32 hex>.ts — aynı Wi-Fi'deki başka biri
     * adresi tahmin edip telefon ekranını izleyemez (TV adresi telefondan alır).
     */
    static volatile String path = "/live/none.ts";
    static String path() { return path; }
    static boolean validPath(String p) {
        int q = p.indexOf('?'); if (q >= 0) p = p.substring(0, q);
        return running && p.equals(path);
    }
    static volatile boolean running = false;
    static volatile TsMuxer muxer;
    /** Yeni TV bağlanınca kodlayıcıdan hemen anahtar kare iste */
    static volatile Runnable requestKeyFrame;
    static volatile long bytesSent = 0;

    /** Kodlayıcıdan gelen bir parça ve kuyruğa girdiği an (gecikme ölçümü için) */
    private static final class Chunk {
        final byte[] data; final boolean key; final long t;
        Chunk(byte[] d, boolean k) { data = d; key = k; t = System.nanoTime(); }
    }
    private static final Chunk END = new Chunk(new byte[0], false);

    private static final class Client {
        final ArrayBlockingQueue<Chunk> q = new ArrayBlockingQueue<>(400);
        volatile boolean waitKey = true, dead = false;
        boolean skipping = false;
    }
    private static final List<Client> clients = new CopyOnWriteArrayList<>();

    /** Bir parça TV'ye bu kadar geç kalmışsa sıradaki anahtar kareye atlanır (gecikme birikmesin) */
    static final long MAX_LAG_NS = 700_000_000L;
    /**
     * Uydu alıcıları oynatmaya başlamak / devam etmek için belli miktarda veri biriktirir.
     * Ekran durağanken kodlayıcı çok az veri üretir ve bu birikim saniyeler sürer (gecikmenin asıl
     * nedeni). Akış en az bu hızda tutulur: eksik kalan kısım boş TS paketleriyle (PID 0x1FFF)
     * doldurulur. Çözücü bu paketleri yok sayar; görüntüye etkisi yoktur.
     */
    static final int MIN_RATE_BPS = 3_000_000;
    private static final byte[] NULLS = nullPackets(16);

    private static byte[] nullPackets(int n) {
        byte[] b = new byte[188 * n];
        java.util.Arrays.fill(b, (byte) 0xFF);
        for (int i = 0; i < n; i++) { int o = i * 188; b[o] = 0x47; b[o + 1] = 0x1F; b[o + 2] = (byte) 0xFF; b[o + 3] = 0x10; }
        return b;
    }

    static int clientCount() { return clients.size(); }

    static void start(boolean audio) {
        byte[] r = new byte[16];
        new java.security.SecureRandom().nextBytes(r);
        StringBuilder h = new StringBuilder();
        for (byte b : r) h.append(String.format("%02x", b));
        path = "/live/" + h + ".ts";
        muxer = new TsMuxer(audio);
        bytesSent = 0;
        running = true;
    }

    static void stop() {
        running = false;
        path = "/live/none.ts";
        for (Client c : clients) { c.dead = true; c.q.clear(); c.q.offer(END); }
    }

    /** Kodlayıcı tarafı: bir parça (kare / ses çerçevesi) yayınla */
    static void push(byte[] data, boolean key) {
        Chunk ch = new Chunk(data, key);
        for (Client c : clients) {
            if (c.dead) continue;
            if (c.waitKey) { if (!key) continue; c.waitKey = false; }
            if (!c.q.offer(ch)) { c.q.clear(); c.waitKey = true; requestKey(); } // çok geride: anahtar kareden yeniden başla
        }
    }

    private static void requestKey() { Runnable r = requestKeyFrame; if (r != null) r.run(); }

    /** MediaServer iş parçacığı: bağlantı kapanana kadar yayını yazar */
    static void serve(String method, java.net.Socket sock) throws Exception {
        OutputStream out = sock.getOutputStream();
        if (!running) {
            out.write("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".getBytes(StandardCharsets.ISO_8859_1));
            return;
        }
        // Küçük gönderim tamponu: ağ katmanında saniyelerce görüntü birikmesin; Nagle kapalı
        try { sock.setSendBufferSize(48 * 1024); } catch (Exception ignored) { }
        try { sock.setTcpNoDelay(true); } catch (Exception ignored) { }
        out.write(("HTTP/1.1 200 OK\r\nContent-Type: video/mp2t\r\nCache-Control: no-cache\r\n"
            + "transferMode.dlna.org: Streaming\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.ISO_8859_1));
        out.flush();
        if ("HEAD".equals(method)) return;
        Client c = new Client();
        clients.add(c);
        requestKey();
        final long windowNs = 40_000_000L;                       // 40 ms'lik dilimlerle hız denetimi
        final int perWindow = (int) (MIN_RATE_BPS / 8L * windowNs / 1_000_000_000L);
        long winStart = System.nanoTime();
        int winBytes = 0;
        try {
            while (running && !c.dead) {
                Chunk ch = c.q.poll(10, TimeUnit.MILLISECONDS);
                if (ch == END) break;
                long now = System.nanoTime();
                if (ch != null) {
                    if (now - ch.t > MAX_LAG_NS && !ch.key) {
                        // Geride kaldı: anahtar kareye kadar at, kodlayıcıdan hemen anahtar kare iste
                        if (!c.skipping) { c.skipping = true; requestKey(); }
                        continue;
                    }
                    if (c.skipping && !ch.key) continue;
                    c.skipping = false;
                    out.write(ch.data);
                    winBytes += ch.data.length;
                    bytesSent += ch.data.length;
                }
                if (now - winStart >= windowNs) {
                    // Bu dilimde az veri gittiyse boş paketlerle tamamla (TV'nin tamponu hızlı dolsun)
                    int need = perWindow - winBytes;
                    while (need > 0) {
                        int n = Math.min(NULLS.length, (need + 187) / 188 * 188);
                        out.write(NULLS, 0, n);
                        need -= n;
                    }
                    winStart = now; winBytes = 0;
                }
                if (c.q.isEmpty()) out.flush();
            }
        } finally {
            clients.remove(c);
        }
    }
}
