package com.sungate.cast;

import java.net.URI;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.regex.Pattern;

/**
 * Video adresi tanıma kuralları — tarayıcı eklentisindeki detect.js'in Java karşılığı
 * (iki taraf aynı kuralları kullansın diye değişiklikler ikisine de yapılmalı).
 */
final class VideoDetect {
    private VideoDetect() { }

    // Reklam / ölçüm adresleri: bunlardan gelen videolar listelenmez
    static final Pattern AD = Pattern.compile("doubleclick|googlesyndication|google-analytics|imasdk|googleads|adservice|adnxs|/ads?[/._-]|[?&]ad[_-]?(id|unit|tag)=|vast|vpaid|preroll|midroll|adserver|advert|pubmatic|criteo|taboola|outbrain|exoclick|juicyads|trafficjunky|popads|propeller", Pattern.CASE_INSENSITIVE);
    // Bu sitelerin parça parça video istekleri işe yaramaz; sayfa linki (yt-dlp) kullanılır
    static final Pattern PAGE_ONLY_HOSTS = Pattern.compile("(^|\\.)(googlevideo\\.com|youtube\\.com|ytimg\\.com|twimg\\.com|ttvnw\\.net|vimeocdn\\.com|fbcdn\\.net|cdninstagram\\.com|tiktokcdn\\.com|dailymotion\\.com|dmcdn\\.net)$", Pattern.CASE_INSENSITIVE);
    // Sayfa linkini yt-dlp'nin doğrudan açabildiği siteler
    static final Pattern YTDLP_PAGES = Pattern.compile("(^|\\.)(youtube\\.com|youtu\\.be|twitch\\.tv|vimeo\\.com|x\\.com|twitter\\.com|dailymotion\\.com|facebook\\.com|instagram\\.com|tiktok\\.com|kick\\.com|reddit\\.com|soundcloud\\.com|bilibili\\.com|rumble\\.com|ok\\.ru|vk\\.com)$", Pattern.CASE_INSENSITIVE);

    static final class Item {
        final String url, kind;
        final long at;
        String referer = "";
        int duration;
        int hits = 1;
        Item(String url, String kind, long at) { this.url = url; this.kind = kind; this.at = at; }
    }

    static String host(String url) {
        try { String h = new URI(url).getHost(); return h == null ? "" : h.toLowerCase(Locale.ROOT); } catch (Exception e) { return ""; }
    }

    private static String path(String url) {
        try { String p = new URI(url).getRawPath(); return p == null ? "" : p.toLowerCase(Locale.ROOT); } catch (Exception e) { return ""; }
    }

    private static String query(String url) {
        try { String q = new URI(url).getRawQuery(); return q == null ? "" : "?" + q; } catch (Exception e) { return ""; }
    }

    /** "hls" | "dash" | "file" | "sub" | "seg" | null */
    static String classifyUrl(String url) {
        if (url == null || !url.matches("(?i)^https?://.+")) return null;
        String h = host(url);
        if (h.isEmpty() || AD.matcher(url).find() || PAGE_ONLY_HOSTS.matcher(h).find()) return null;
        String p = path(url), q = query(url);
        if (p.matches(".*\\.m3u8?$") || Pattern.compile("[?&](format|type|ext|output)=m3u8", Pattern.CASE_INSENSITIVE).matcher(q).find()) return "hls";
        if (p.endsWith(".mpd")) return "dash";
        if (p.matches(".*\\.(mp4|m4v|webm|mkv|mov)$")) return "file";
        if (p.matches(".*\\.(vtt|srt|ass|ssa)$")) return "sub";
        if (p.matches(".*\\.(ts|m4s|m4a|aac|key|cmfv|cmfa)$") || Pattern.compile("/seg(ment)?[-_]?\\d+", Pattern.CASE_INSENSITIVE).matcher(p).find()) return "seg";
        return null;
    }

    static boolean isYtdlpPage(String url) {
        String h = host(url);
        return !h.isEmpty() && YTDLP_PAGES.matcher(h).find();
    }

    /** Puan: yüksek olan önce. Yayın listesi > dosya; "önizleme" adları geriye. */
    static int score(Item it) {
        int s = "hls".equals(it.kind) ? 30 : "dash".equals(it.kind) ? 20 : 10;
        String u = it.url;
        if (Pattern.compile("master|playlist|index|manifest", Pattern.CASE_INSENSITIVE).matcher(u).find()) s += 4;
        if (Pattern.compile("preview|thumb|trailer|teaser|sprite|intro", Pattern.CASE_INSENSITIVE).matcher(u).find()) s -= 8;
        if ("hls".equals(it.kind) && Pattern.compile("(^|[/_-])(audio|aud|subs?|text)[/_.-]", Pattern.CASE_INSENSITIVE).matcher(u).find()) s -= 12;
        if (it.duration > 0 && it.duration < 60) s -= 10; // birkaç saniyelik: reklam / tanıtım
        return s;
    }

    static List<Item> rank(List<Item> items) {
        List<Item> out = new ArrayList<>(items);
        Collections.sort(out, (a, b) -> score(b) != score(a) ? score(b) - score(a) : Long.compare(a.at, b.at));
        return out;
    }

    /** "Film Adı izle | Site" → "Film Adı" */
    static String cleanTitle(String t) {
        String s = t == null ? "" : t.replaceAll("\\s+", " ").trim();
        String[] parts = s.split("\\s+[|–—]\\s+|\\s+-\\s+(?=[^-]{2,30}$)");
        if (parts.length > 1 && parts[parts.length - 1].length() <= 30) {
            StringBuilder b = new StringBuilder();
            for (int i = 0; i < parts.length - 1; i++) { if (i > 0) b.append(" - "); b.append(parts[i]); }
            s = b.toString();
        }
        s = s.replaceAll("(?i)\\s*[-–]?\\s*((full\\s*)?(hd|4k|1080p|720p)?\\s*(online\\s*)?[iİı]zle|watch online)(\\s.*)?$", "").trim();
        if (s.length() > 150) s = s.substring(0, 150);
        return s.isEmpty() ? "SunGate Video" : s;
    }

    /** Altyazı metni Türkçe mi (kabaca: Türkçe harfler / sık kelimeler) */
    static boolean isTurkishText(String text) {
        if (text == null) return false;
        String t = text.length() > 20000 ? text.substring(0, 20000) : text;
        String[] words = t.toLowerCase(Locale.ROOT).split("[^a-zçğıöşüâî]+");
        int n = 0, special = 0, common = 0;
        for (String w : words) {
            if (w.isEmpty()) continue;
            n++;
            if (w.matches(".*[ğış].*")) special++;
            if (w.matches("bir|ve|bu|ne|için|değil|ben|sen|evet|hayır")) common++;
        }
        return n >= 20 && ((double) special / n > 0.03 || (double) common / n > 0.04);
    }
}
