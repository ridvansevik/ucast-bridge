package com.sungate.cast;

import android.content.Context;
import android.net.wifi.WifiManager;

import org.json.JSONArray;
import org.json.JSONObject;

import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.NetworkInterface;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * TV ile konuşma: komut gönderme (UDP 9098) ve TV'yi kendiliğinden bulma (UDP 8998 sinyali).
 * TV açıkken 2-3 saniyede bir ağa şifreli "buradayım" paketi atar; içinde adı ve komut portu var.
 */
public final class TvLink {
    public static final int DEFAULT_PORT = 9098;
    public static final int BEACON_PORT = 8998;

    public static final class Device {
        public String ip, name, uuid; public int port; public long lastSeen;
    }

    private static final Map<String, Device> devices = Collections.synchronizedMap(new LinkedHashMap<>());
    private static final ExecutorService sendPool = Executors.newSingleThreadExecutor();
    private static Thread beaconThread;
    private static DatagramSocket beaconSocket;
    private static WifiManager.MulticastLock multicastLock;

    private TvLink() { }

    /** TV sinyalini dinlemeye başla (Android yayın paketlerini kilit almadan bırakabilir) */
    public static synchronized void startDiscovery(Context ctx) {
        if (beaconThread != null) return;
        try {
            WifiManager wm = (WifiManager) ctx.getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            multicastLock = wm.createMulticastLock("sungate-beacon");
            multicastLock.setReferenceCounted(false);
            multicastLock.acquire();
        } catch (Exception ignored) { }
        beaconThread = new Thread(() -> {
            try {
                beaconSocket = new DatagramSocket(null);
                beaconSocket.setReuseAddress(true);
                beaconSocket.setBroadcast(true);
                beaconSocket.bind(new InetSocketAddress(BEACON_PORT));
                byte[] buf = new byte[4096];
                while (!Thread.currentThread().isInterrupted()) {
                    DatagramPacket p = new DatagramPacket(buf, buf.length);
                    beaconSocket.receive(p);
                    String raw = new String(p.getData(), 0, p.getLength(), StandardCharsets.UTF_8);
                    if (!raw.contains("json=")) continue;
                    String dec = Ucast.decrypt(raw);
                    if (!dec.contains("{")) continue;
                    try {
                        JSONObject j = new JSONObject(dec.substring(dec.indexOf('{')));
                        Device d = new Device();
                        d.ip = p.getAddress().getHostAddress();
                        d.name = j.optString("name", "SunGate TV");
                        d.port = j.optInt("s_port", DEFAULT_PORT);
                        d.uuid = j.optString("uuid", "");
                        d.lastSeen = System.currentTimeMillis();
                        devices.put(d.ip, d);
                    } catch (Exception ignored) { }
                }
            } catch (Exception ignored) {
                // Port meşgulse (başka bir UCast uygulaması açık) veya Wi-Fi kapalıysa keşif çalışmaz; IP elle girilebilir
            } finally {
                // Dinleyici durdu: bir sonraki startDiscovery() (uygulamaya dönünce) yeniden denesin
                synchronized (TvLink.class) {
                    try { if (beaconSocket != null) beaconSocket.close(); } catch (Exception ignored) { }
                    beaconSocket = null;
                    if (beaconThread == Thread.currentThread()) beaconThread = null;
                }
            }
        }, "sungate-beacon");
        beaconThread.setDaemon(true);
        beaconThread.start();
    }

    /** Son 30 sn'de sinyal veren cihazlar */
    public static JSONArray devicesJson() {
        JSONArray a = new JSONArray();
        long now = System.currentTimeMillis();
        synchronized (devices) {
            for (Device d : devices.values()) {
                if (now - d.lastSeen > 30000) continue;
                try {
                    a.put(new JSONObject().put("ip", d.ip).put("name", d.name).put("port", d.port).put("uuid", d.uuid));
                } catch (Exception ignored) { }
            }
        }
        return a;
    }

    public static String uuidFor(String ip) {
        Device d = devices.get(ip);
        return d != null && d.uuid != null ? d.uuid : "";
    }

    /**
     * Kayıtlı TV'nin güncel adresi. Modem TV'ye yeni IP verdiyse (elektrik kesintisi, modem
     * yeniden başlatma) TV'nin sinyalindeki kimlikten (uuid) yeni adres bulunur ve kaydedilir;
     * kullanıcının IP'yi yeniden girmesine gerek kalmaz.
     */
    public static String resolveTv(Context c) {
        android.content.SharedPreferences p = c.getSharedPreferences("sungate", Context.MODE_PRIVATE);
        String ip = p.getString("tvIp", "");
        String uuid = p.getString("tvUuid", "");
        if (uuid.isEmpty()) {
            // Eski kayıt: TV görüldüyse kimliğini öğren
            String u = uuidFor(ip);
            if (!u.isEmpty()) p.edit().putString("tvUuid", u).apply();
            return ip;
        }
        long now = System.currentTimeMillis();
        Device seen = devices.get(ip);
        if (seen != null && uuid.equals(seen.uuid) && now - seen.lastSeen < 30000) return ip;
        synchronized (devices) {
            for (Device d : devices.values()) {
                if (uuid.equals(d.uuid) && now - d.lastSeen < 30000 && !d.ip.equals(ip)) {
                    p.edit().putString("tvIp", d.ip).apply();
                    return d.ip;
                }
            }
        }
        return ip;
    }

    /** TV'nin son yayın sinyali kaç ms önce alındı (hiç alınmadıysa -1) */
    public static long lastSeenAgo(String ip) {
        Device d = ip == null ? null : devices.get(ip);
        return d == null ? -1 : System.currentTimeMillis() - d.lastSeen;
    }

    public static int portFor(String ip) {
        Device d = devices.get(ip);
        return d != null && d.port > 0 ? d.port : DEFAULT_PORT;
    }

    /** Şifreli paketi TV'ye gönderir (ağ işlemi ana iş parçacığında yapılamaz) */
    public static void send(String ip, String payload, Callback cb) {
        sendPool.execute(() -> {
            try (DatagramSocket s = new DatagramSocket()) {
                byte[] b = payload.getBytes(StandardCharsets.UTF_8);
                s.send(new DatagramPacket(b, b.length, InetAddress.getByName(ip), portFor(ip)));
                if (cb != null) cb.done(null);
            } catch (Exception e) {
                if (cb != null) cb.done(e.getMessage() == null ? e.toString() : e.getMessage());
            }
        });
    }

    public interface Callback { void done(String error); }

    /**
     * Telefonun ev ağındaki adresi (TV'nin bize bağlanacağı adres). TV adresi biliniyorsa
     * aynı alt ağdaki arayüz seçilir (mobil veri / VPN arayüzü değil).
     */
    public static String localIp(String tvIp) {
        String fallback = null;
        try {
            String prefix = tvIp != null && tvIp.lastIndexOf('.') > 0 ? tvIp.substring(0, tvIp.lastIndexOf('.') + 1) : null;
            for (NetworkInterface ni : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!ni.isUp() || ni.isLoopback()) continue;
                for (InetAddress a : Collections.list(ni.getInetAddresses())) {
                    if (!(a instanceof Inet4Address)) continue;
                    String ip = a.getHostAddress();
                    if (prefix != null && ip.startsWith(prefix)) return ip;
                    boolean lan = ip.startsWith("192.168.") || ip.startsWith("10.") || ip.matches("172\\.(1[6-9]|2\\d|3[01])\\..*");
                    if (lan && (fallback == null || ni.getName().startsWith("wlan"))) fallback = ip;
                }
            }
        } catch (Exception ignored) { }
        return fallback;
    }
}
