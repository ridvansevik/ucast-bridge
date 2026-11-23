package com.sungate.cast;

import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/**
 * IPTV kanalı yayında mı? Adresin ilk birkaç KB'ı istenir:
 *  - HTTP hata kodu, zaman aşımı, bağlantı hatası → kapalı
 *  - .m3u8 ise içerik "#EXTM3U" ile başlamalı (bazı sunucular hata sayfasını 200 ile döndürür)
 * Telefonun ağından denenir: Türkiye'den engelli (yurt dışı) kanallar da kapalı görünür, ki istenen de bu.
 */
final class LinkCheck {
    private LinkCheck() { }

    static boolean alive(String url) {
        String u = url;
        try {
            for (int hop = 0; hop < 5; hop++) {
                HttpURLConnection c = (HttpURLConnection) new URL(u).openConnection();
                c.setInstanceFollowRedirects(false);
                c.setConnectTimeout(4000);
                c.setReadTimeout(5000);
                c.setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android) SunGate/1.0");
                c.setRequestProperty("Range", "bytes=0-4095");
                int code = c.getResponseCode();
                String loc = c.getHeaderField("Location");
                if (code >= 300 && code < 400 && loc != null) { u = new URL(new URL(u), loc).toString(); c.disconnect(); continue; }
                if (code >= 400) { c.disconnect(); return false; }
                byte[] b = new byte[512];
                int n = 0;
                try (InputStream in = c.getInputStream()) {
                    int r;
                    while (n < b.length && (r = in.read(b, n, b.length - n)) > 0) n += r;
                } finally { c.disconnect(); }
                String head = new String(b, 0, Math.max(0, n), StandardCharsets.ISO_8859_1).trim();
                String ct = String.valueOf(c.getContentType()).toLowerCase();
                boolean playlist = u.toLowerCase().contains(".m3u8") || ct.contains("mpegurl");
                if (playlist) return head.startsWith("#EXTM3U") || head.startsWith((char) 0xFEFF + "#EXTM3U") || head.contains("#EXT");
                if (head.startsWith("<!DOCTYPE") || head.startsWith("<html")) return false;
                return n > 0;
            }
        } catch (Exception e) { return false; }
        return false;
    }
}
