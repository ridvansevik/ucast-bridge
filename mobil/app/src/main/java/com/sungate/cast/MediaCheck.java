package com.sungate.cast;

import android.content.Context;
import android.media.MediaExtractor;
import android.media.MediaFormat;

import org.json.JSONObject;

/**
 * Telefondaki videonun TV'de açılıp açılmayacağını önceden tahmin eder (dosyanın başlığına bakar, hızlıdır).
 * Sungate VIP Star Plus HD: H.264 8 bit, en fazla 1080p; ses AAC / MP3 / AC3 / MP2.
 * Yeni telefonların çoğu varsayılan olarak HEVC (H.265) ve 4K çeker → TV'de siyah ekran.
 */
final class MediaCheck {
    private MediaCheck() { }

    static JSONObject analyze(Context c, MediaServer.Item it) {
        JSONObject o = new JSONObject();
        MediaExtractor ex = new MediaExtractor();
        try {
            ex.setDataSource(c, it.uri, null);
            String v = null, a = null; int w = 0, h = 0, profile = -1; long durUs = 0;
            for (int i = 0; i < ex.getTrackCount(); i++) {
                MediaFormat f = ex.getTrackFormat(i);
                String m = f.getString(MediaFormat.KEY_MIME);
                if (m == null) continue;
                if (f.containsKey(MediaFormat.KEY_DURATION)) durUs = Math.max(durUs, f.getLong(MediaFormat.KEY_DURATION));
                if (m.startsWith("video/") && v == null) {
                    v = m;
                    w = f.containsKey(MediaFormat.KEY_WIDTH) ? f.getInteger(MediaFormat.KEY_WIDTH) : 0;
                    h = f.containsKey(MediaFormat.KEY_HEIGHT) ? f.getInteger(MediaFormat.KEY_HEIGHT) : 0;
                    if (f.containsKey(MediaFormat.KEY_PROFILE)) profile = f.getInteger(MediaFormat.KEY_PROFILE);
                } else if (m.startsWith("audio/") && a == null) a = m;
            }
            o.put("duration", durUs / 1000000L);
            StringBuilder why = new StringBuilder();
            if (v != null) {
                o.put("video", label(v)).put("width", w).put("height", h);
                int big = Math.max(w, h), small = Math.min(w, h);
                if (!"video/avc".equals(v) && !"video/mpeg2".equals(v) && !"video/mp4v-es".equals(v)) why.append(label(v));
                else if ("video/avc".equals(v) && profile == 0x10 /* AVCProfileHigh10 */) why.append("10 bit H.264");
                if (big > 1920 || small > 1088) why.append(why.length() > 0 ? ", " : "").append(small >= 2000 ? "4K" : big + "×" + small);
            }
            if (a != null) {
                o.put("audio", label(a));
                boolean audioOk = a.equals("audio/mp4a-latm") || a.equals("audio/mpeg") || a.equals("audio/ac3")
                    || a.equals("audio/mpeg-L2") || a.equals("audio/raw");
                if (!audioOk) why.append(why.length() > 0 ? ", ses " : "ses ").append(label(a));
            }
            o.put("ok", why.length() == 0).put("why", why.toString());
        } catch (Exception e) {
            try { o.put("ok", true).put("unknown", true); } catch (Exception ignored) { }
        } finally {
            ex.release();
        }
        return o;
    }

    private static String label(String mime) {
        switch (mime) {
            case "video/hevc": return "HEVC (H.265)";
            case "video/avc": return "H.264";
            case "video/x-vnd.on2.vp9": return "VP9";
            case "video/x-vnd.on2.vp8": return "VP8";
            case "video/av01": return "AV1";
            case "video/dolby-vision": return "Dolby Vision";
            case "audio/mp4a-latm": return "AAC";
            case "audio/mpeg": return "MP3";
            case "audio/ac3": return "AC3";
            case "audio/eac3": return "E-AC3";
            case "audio/opus": return "Opus";
            case "audio/vorbis": return "Vorbis";
            case "audio/flac": return "FLAC";
            case "audio/raw": return "PCM";
            default: return mime.substring(mime.indexOf('/') + 1).toUpperCase();
        }
    }
}
