package com.sungate.cast;

import android.app.Activity;
import android.os.Bundle;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.widget.Toast;

/** Ana ekran kısayolu (TV sessiz / güç): arayüz açmadan tek komut gönderir. */
public class QuickKeyActivity extends Activity {
    @Override protected void onCreate(Bundle b) {
        super.onCreate(b);
        String key = getIntent() == null ? null : getIntent().getStringExtra("key");
        String path = key == null ? null : Ucast.KEYS.get(key);
        String tv = TvLink.resolveTv(this);
        if (path == null) { finish(); return; }
        if (tv.isEmpty()) {
            Toast.makeText(this, "Önce SunGate'te TV seçin", Toast.LENGTH_SHORT).show();
        } else {
            TvLink.send(tv, Ucast.payload(path, "", "key", "post"), null);
            try {
                Vibrator v = getSystemService(Vibrator.class);
                if (v != null) { if (android.os.Build.VERSION.SDK_INT >= 26) v.vibrate(VibrationEffect.createOneShot(15, VibrationEffect.DEFAULT_AMPLITUDE)); else v.vibrate(15); }
            } catch (Exception ignored) { }
        }
        finish();
        overridePendingTransition(0, 0);
    }
}
