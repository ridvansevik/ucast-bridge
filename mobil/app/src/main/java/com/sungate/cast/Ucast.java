package com.sungate.cast;

import android.util.Base64;

import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.HashMap;
import java.util.Map;

/**
 * UCast paket şifrelemesi (TV'deki libnative_lib.so → U_Cast_ENcode_Buf).
 * 1) rastgele 11 harflik anahtar  2) UTF-8 baytlar anahtarla döngüsel XOR  3) Base64
 * 4) anahtar sona eklenir  5) [0]↔[son] ve [2]↔[son-2] takası  6) başına "json="
 * Bilgisayardaki sürüm: sungate/src/Crypto.js (birebir aynı).
 */
public final class Ucast {
    private static final String CHARSET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    private static final SecureRandom RNG = new SecureRandom();

    /** Kumanda tuşları (UCast RemoteFragment.java). volumn_* yazım hatası TV yazılımında böyle. */
    public static final Map<String, String> KEYS = new HashMap<>();
    static {
        String[][] k = {
            {"play", "play"}, {"pause", "pause"}, {"stop", "stop"}, {"fast_forward", "fast_forward"},
            {"rewind", "rewind"}, {"next", "next"}, {"previous", "previous"}, {"record", "record"},
            {"volume_up", "volumn_up"}, {"volume_down", "volumn_down"}, {"mute", "mute"},
            {"channel_up", "channel_up"}, {"channel_down", "channel_down"},
            {"up", "up"}, {"down", "down"}, {"left", "left"}, {"right", "right"}, {"enter", "enter"},
            {"menu", "menu"}, {"exit", "exit"}, {"back", "return"}, {"info", "info"}, {"power", "power"},
            {"source", "source"}, {"epg", "epg"}, {"fav", "fav"}, {"subtitle", "subtitle"}, {"audio", "audio"},
            {"tv_radio", "tv_radio"}, {"pageup", "pageup"}, {"pagedown", "pagedown"},
            {"num0", "zero"}, {"num1", "one"}, {"num2", "two"}, {"num3", "three"}, {"num4", "four"},
            {"num5", "five"}, {"num6", "six"}, {"num7", "seven"}, {"num8", "eight"}, {"num9", "nine"},
            {"red", "red"}, {"green", "green"}, {"yellow", "yellow"}, {"blue", "blue"},
        };
        for (String[] e : k) KEYS.put(e[0], "/api/ir/" + e[1]);
    }

    private Ucast() { }

    static String swap(String s) {
        if (s == null || s.length() < 4) return s;
        char[] a = s.toCharArray();
        int n = a.length;
        char t = a[0]; a[0] = a[n - 1]; a[n - 1] = t;
        t = a[2]; a[2] = a[n - 3]; a[n - 3] = t;
        return new String(a);
    }

    public static String encrypt(String json) {
        StringBuilder key = new StringBuilder(11);
        for (int i = 0; i < 11; i++) key.append(CHARSET.charAt(RNG.nextInt(CHARSET.length())));
        byte[] plain = json.getBytes(StandardCharsets.UTF_8);
        byte[] cipher = new byte[plain.length];
        for (int i = 0; i < plain.length; i++) cipher[i] = (byte) (plain[i] ^ key.charAt(i % 11));
        String b64 = Base64.encodeToString(cipher, Base64.NO_WRAP);
        return "json=" + swap(b64 + key);
    }

    public static String decrypt(String payload) {
        if (payload == null) return "";
        String s = payload.trim();
        if (s.startsWith("json=")) s = s.substring(5);
        if (s.length() < 15) return "";
        String u = swap(s);
        String key = u.substring(u.length() - 11);
        try {
            byte[] c = Base64.decode(u.substring(0, u.length() - 11), Base64.DEFAULT);
            byte[] p = new byte[c.length];
            for (int i = 0; i < c.length; i++) p[i] = (byte) (c[i] ^ key.charAt(i % 11));
            return new String(p, StandardCharsets.UTF_8);
        } catch (Exception e) {
            return "";
        }
    }

    /** JSON.stringify ile aynı kaçış (TV ayrıştırıcısı "\/" gibi gereksiz kaçışları sevmeyebilir) */
    static String quote(String s) {
        StringBuilder b = new StringBuilder(s.length() + 2).append('"');
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"': b.append("\\\""); break;
                case '\\': b.append("\\\\"); break;
                case '\n': b.append("\\n"); break;
                case '\r': b.append("\\r"); break;
                case '\t': b.append("\\t"); break;
                case '\b': b.append("\\b"); break;
                case '\f': b.append("\\f"); break;
                default:
                    if (c < 0x20) b.append(String.format("\\u%04x", (int) c));
                    else b.append(c);
            }
        }
        return b.append('"').toString();
    }

    /** type: video | music | imag | m3u | key ; use: play | down | post */
    public static String payload(String url, String name, String type, String use) {
        String json = "{\"url\":" + quote(url) + ",\"name\":" + quote(name == null ? "" : name)
            + ",\"len\":" + url.length() + ",\"type\":\"" + type + "\",\"use\":\"" + use + "\"}";
        return encrypt(json);
    }
}
