package com.sungate.cast;

import android.content.SharedPreferences;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/**
 * Bilgisayardaki SunGate sunucusuyla ilgili ortak işler: açık mı, uykudaysa uyandır (Wake-on-LAN).
 *
 * Sunucu /api/health cevabında ağ kartlarının adresini (MAC) verir; uygulama bunu saklar. Bilgisayar
 * uykudayken sunucu cevap vermez: uygulama o adrese "sihirli paket" gönderir, ağ kartı paketi görünce
 * bilgisayarı uyandırır, sunucu kaldığı yerden sürer.
 */
final class PcLink {
    private PcLink() { }

    interface Progress { void say(String msg); }

    /** Sunucu cevap veriyor mu; veriyorsa uyandırma adreslerini de saklar */
    static boolean alive(SharedPreferences prefs, String base, int timeoutMs) {
        if (base == null || base.isEmpty()) return false;
        try {
            HttpURLConnection c = (HttpURLConnection) new URL(base + "/api/health").openConnection();
            c.setConnectTimeout(timeoutMs);
            c.setReadTimeout(timeoutMs * 3);
            if (!MainActivity.pcPin.isEmpty()) c.setRequestProperty("X-SunGate-Pin", MainActivity.pcPin);
            if (c.getResponseCode() != 200) return false;
            remember(prefs, read(c.getInputStream()));
            return true;
        } catch (Exception e) { return false; }
    }

    /** /api/health cevabındaki MAC adreslerini sakla (bilgisayar uyuyunca lazım olacak) */
    static void remember(SharedPreferences prefs, String healthJson) {
        try {
            JSONObject w = new JSONObject(healthJson).optJSONObject("wake");
            JSONArray macs = w == null ? null : w.optJSONArray("macs");
            if (macs == null || macs.length() == 0) return;
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < macs.length() && i < 4; i++) {
                String m = macs.optString(i).toLowerCase();
                if (!m.matches("([0-9a-f]{2}:){5}[0-9a-f]{2}")) continue;
                if (sb.length() > 0) sb.append(',');
                sb.append(m);
            }
            if (sb.length() > 0 && !sb.toString().equals(prefs.getString("pcMacs", ""))) prefs.edit().putString("pcMacs", sb.toString()).apply();
        } catch (Exception ignored) { }
    }

    static boolean canWake(SharedPreferences prefs) { return !prefs.getString("pcMacs", "").isEmpty(); }

    /** Sihirli paket: 6 × 0xFF, ardından MAC 16 kez */
    static byte[] magic(String mac) {
        String[] p = mac.split("[:-]");
        if (p.length != 6) throw new IllegalArgumentException("MAC");
        byte[] m = new byte[6];
        for (int i = 0; i < 6; i++) m[i] = (byte) Integer.parseInt(p[i], 16);
        byte[] out = new byte[102];
        for (int i = 0; i < 6; i++) out[i] = (byte) 0xFF;
        for (int r = 0; r < 16; r++) System.arraycopy(m, 0, out, 6 + r * 6, 6);
        return out;
    }

    /**
     * Uyandırma paketlerini gönder: genel yayın (255.255.255.255), ağın yayın adresi (x.x.x.255) ve
     * bilgisayarın kendi adresi; 9 ve 7 numaralı kapılar. Bazı modemler genel yayını Wi-Fi'ye geçirmez,
     * bazı ağ kartları da sadece kendi adresine geleni görür: hepsi denenir.
     */
    static int sendWake(SharedPreferences prefs, String pcBase) {
        String macs = prefs.getString("pcMacs", "");
        if (macs.isEmpty()) return 0;
        java.util.LinkedHashSet<String> targets = new java.util.LinkedHashSet<>();
        targets.add("255.255.255.255");
        String host = "";
        try { host = new URL(pcBase).getHost(); } catch (Exception ignored) { }
        if (host.matches("\\d+\\.\\d+\\.\\d+\\.\\d+")) {
            targets.add(host.substring(0, host.lastIndexOf('.')) + ".255");
            targets.add(host);
        }
        int sent = 0;
        try (DatagramSocket s = new DatagramSocket()) {
            s.setBroadcast(true);
            for (String mac : macs.split(",")) {
                byte[] pkt;
                try { pkt = magic(mac.trim()); } catch (Exception e) { continue; }
                for (String t : targets) {
                    for (int port : new int[] { 9, 7 }) {
                        try { s.send(new DatagramPacket(pkt, pkt.length, InetAddress.getByName(t), port)); sent++; } catch (Exception ignored) { }
                    }
                }
            }
        } catch (Exception ignored) { }
        return sent;
    }

    /**
     * Bilgisayar açık değilse uyandırıp sunucunun cevap vermesini bekler (en çok ~40 sn).
     * Arka plan iş parçacığından çağrılmalı.
     * @return true: sunucu hazır
     */
    static boolean ensureAwake(SharedPreferences prefs, String pcBase, Progress progress) {
        if (pcBase == null || pcBase.isEmpty()) return false;
        if (alive(prefs, pcBase, 1500)) return true;
        if (!canWake(prefs)) return false;
        if (progress != null) progress.say("Bilgisayar uyandırılıyor…");
        long start = System.currentTimeMillis(), lastSend = 0;
        while (System.currentTimeMillis() - start < 40000) {
            if (System.currentTimeMillis() - lastSend > 5000) { sendWake(prefs, pcBase); lastSend = System.currentTimeMillis(); }
            if (alive(prefs, pcBase, 1200)) {
                if (progress != null) progress.say("Bilgisayar uyandı");
                // Ağ kartı uyanır uyanmaz cevap verir; sunucunun diğer işleri bir an daha ister
                try { Thread.sleep(800); } catch (InterruptedException ignored) { }
                return true;
            }
            try { Thread.sleep(1000); } catch (InterruptedException e) { return false; }
        }
        return false;
    }

    static String read(InputStream in) throws java.io.IOException {
        ByteArrayOutputStream bo = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while (in != null && (n = in.read(buf)) > 0) { bo.write(buf, 0, n); if (bo.size() > 2_000_000) break; }
        return bo.toString("UTF-8");
    }

    /** Sunucuya JSON gönder (panel şifresi varsa başlığa eklenir) */
    static String post(String url, String json, int readTimeoutMs) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        if (!MainActivity.pcPin.isEmpty()) c.setRequestProperty("X-SunGate-Pin", MainActivity.pcPin);
        c.setConnectTimeout(5000);
        c.setReadTimeout(readTimeoutMs);
        c.setRequestMethod("POST");
        c.setDoOutput(true);
        c.setRequestProperty("Content-Type", "application/json; charset=utf-8");
        c.getOutputStream().write(json.getBytes(StandardCharsets.UTF_8));
        return read(c.getResponseCode() >= 400 ? c.getErrorStream() : c.getInputStream());
    }

    /** Sunucunun hata cevabını kullanıcıya gösterilecek cümleye çevirir */
    static String errorText(JSONObject r) {
        if ("AUTH_REQUIRED".equals(r.optString("code"))) return MainActivity.pcPin.isEmpty()
            ? "Bilgisayar paneli şifreli: TV sekmesi › Bilgisayar paneli bölümüne şifreyi yazın."
            : "Bilgisayar paneli şifresi yanlış: TV sekmesinden düzeltin.";
        return r.optString("error", "bilinmeyen hata") + (r.has("hint") ? " — " + r.optString("hint") : "");
    }

    /** Uyanmadıysa kullanıcıya ne yapacağını söyleyen cümle */
    static String unreachable(SharedPreferences prefs) {
        return canWake(prefs)
            ? "Bilgisayar uyandırılamadı. Kapalı mı (uykuda değil)? Wi-Fi'den uyanma açık mı? Kablolu bağlıysa daha güvenilir."
            : "Bilgisayara ulaşılamadı. Bilgisayar açıkken uygulamayı bir kez açın: uyandırma adresi öğrenilir, sonra uykudayken de uyandırılabilir.";
    }
}
