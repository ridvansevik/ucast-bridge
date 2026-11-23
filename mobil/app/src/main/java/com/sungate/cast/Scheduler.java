package com.sungate.cast;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.Calendar;

/**
 * Telefondan zamanlı işler (bilgisayar gerekmez): belirli saatte/günlerde IPTV kanalı açmak,
 * TV'yi kapatmak (güç tuşu) veya oynatmayı durdurmak.
 * Kayıt biçimi (SharedPreferences "schedules"):
 *   { id, time:"21:45", days:[1..7] (1 = Pazartesi; boş = bir kez), enabled,
 *     action:"channel"|"power"|"stop", url?, name? }
 * Her kayıt için bir alarm kurulur; çalınca ScheduleReceiver işi yapar ve sıradakini kurar.
 */
final class Scheduler {
    private Scheduler() { }

    static final String ACTION_FIRE = "com.sungate.cast.SCHEDULE_FIRE";

    static SharedPreferences prefs(Context c) { return c.getSharedPreferences("sungate", Context.MODE_PRIVATE); }

    static JSONArray load(Context c) {
        try { return new JSONArray(prefs(c).getString("schedules", "[]")); } catch (Exception e) { return new JSONArray(); }
    }

    /** Gelen listeyi doğrula ve kaydet (bozuk kayıtlar atılır) */
    static JSONArray save(Context c, String json) throws Exception {
        JSONArray in = new JSONArray(json), out = new JSONArray();
        for (int i = 0; i < in.length() && out.length() < 30; i++) {
            JSONObject o = in.optJSONObject(i);
            if (o == null || !o.optString("time").matches("([01]\\d|2[0-3]):[0-5]\\d")) continue;
            String a = o.optString("action");
            if (!a.equals("channel") && !a.equals("power") && !a.equals("stop")) continue;
            if (a.equals("channel") && !o.optString("url").matches("(?i)(https?|rtmp|rtsp|udp)://.+")) continue;
            if (o.optInt("id", 0) <= 0) o.put("id", 1000 + (int) (Math.random() * 900000));
            JSONArray days = new JSONArray(), d = o.optJSONArray("days");
            if (d != null) for (int k = 0; k < d.length(); k++) { int v = d.optInt(k); if (v >= 1 && v <= 7) days.put(v); }
            o.put("days", days);
            out.put(o);
        }
        cancelAll(c, load(c));
        prefs(c).edit().putString("schedules", out.toString()).apply();
        reschedule(c);
        return out;
    }

    /** Bir sonraki çalışma zamanı (ms); devre dışıysa -1 */
    static long next(JSONObject o, long now) {
        if (!o.optBoolean("enabled", true)) return -1;
        String[] hm = o.optString("time", "00:00").split(":");
        int h = Integer.parseInt(hm[0]), m = Integer.parseInt(hm[1]);
        JSONArray days = o.optJSONArray("days");
        Calendar cal = Calendar.getInstance();
        cal.setTimeInMillis(now);
        cal.set(Calendar.SECOND, 0); cal.set(Calendar.MILLISECOND, 0);
        cal.set(Calendar.HOUR_OF_DAY, h); cal.set(Calendar.MINUTE, m);
        for (int add = 0; add < 8; add++) {
            if (add > 0) cal.add(Calendar.DAY_OF_YEAR, 1);
            if (cal.getTimeInMillis() <= now + 1000) continue;
            if (days == null || days.length() == 0) return cal.getTimeInMillis();
            int iso = (cal.get(Calendar.DAY_OF_WEEK) + 5) % 7 + 1; // Pazar=1 → 7, Pazartesi=2 → 1
            for (int k = 0; k < days.length(); k++) if (days.optInt(k) == iso) return cal.getTimeInMillis();
        }
        return -1;
    }

    private static PendingIntent pi(Context c, int id) {
        Intent i = new Intent(c, ScheduleReceiver.class).setAction(ACTION_FIRE).putExtra("id", id);
        return PendingIntent.getBroadcast(c, id, i, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    static void cancelAll(Context c, JSONArray list) {
        AlarmManager am = (AlarmManager) c.getSystemService(Context.ALARM_SERVICE);
        for (int i = 0; i < list.length(); i++) {
            JSONObject o = list.optJSONObject(i);
            if (o != null) am.cancel(pi(c, o.optInt("id")));
        }
    }

    /** Tam zamanlı alarm izni (Android 12+ kullanıcı verir); yoksa ±1 dk pencereli alarm kurulur */
    static boolean exactAllowed(Context c) {
        if (Build.VERSION.SDK_INT < 31) return true;
        return ((AlarmManager) c.getSystemService(Context.ALARM_SERVICE)).canScheduleExactAlarms();
    }

    static void reschedule(Context c) {
        AlarmManager am = (AlarmManager) c.getSystemService(Context.ALARM_SERVICE);
        JSONArray list = load(c);
        long now = System.currentTimeMillis();
        boolean exact = exactAllowed(c);
        for (int i = 0; i < list.length(); i++) {
            JSONObject o = list.optJSONObject(i);
            if (o == null) continue;
            int id = o.optInt("id");
            long at = next(o, now);
            PendingIntent p = pi(c, id);
            if (at < 0) { am.cancel(p); continue; }
            try {
                if (exact) am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, p);
                else am.setWindow(AlarmManager.RTC_WAKEUP, at, 60_000, p);
            } catch (SecurityException e) {
                am.setWindow(AlarmManager.RTC_WAKEUP, at, 60_000, p);
            }
        }
    }

    static JSONObject find(Context c, int id) {
        JSONArray list = load(c);
        for (int i = 0; i < list.length(); i++) { JSONObject o = list.optJSONObject(i); if (o != null && o.optInt("id") == id) return o; }
        return null;
    }

    /** Bir kez çalışan kayıt çalıştıktan sonra kapatılır */
    static void disableOnce(Context c, int id) {
        try {
            JSONArray list = load(c);
            for (int i = 0; i < list.length(); i++) {
                JSONObject o = list.optJSONObject(i);
                if (o != null && o.optInt("id") == id) {
                    JSONArray d = o.optJSONArray("days");
                    if (d == null || d.length() == 0) o.put("enabled", false);
                    o.put("lastRun", System.currentTimeMillis());
                }
            }
            prefs(c).edit().putString("schedules", list.toString()).apply();
        } catch (Exception ignored) { }
    }
}
