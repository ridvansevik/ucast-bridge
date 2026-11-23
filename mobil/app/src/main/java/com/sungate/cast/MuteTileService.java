package com.sungate.cast;

import android.service.quicksettings.Tile;
import android.service.quicksettings.TileService;

/** Bildirim panelinde "TV sessiz" düğmesi: dokununca TV'ye sessiz tuşu gider. */
public class MuteTileService extends TileService {
    @Override public void onStartListening() {
        Tile t = getQsTile();
        if (t == null) return;
        boolean has = !TvLink.resolveTv(this).isEmpty();
        t.setState(has ? Tile.STATE_INACTIVE : Tile.STATE_UNAVAILABLE);
        if (android.os.Build.VERSION.SDK_INT >= 29) t.setSubtitle(has ? "SunGate" : "TV seçilmedi");
        t.updateTile();
    }

    @Override public void onClick() {
        String tv = TvLink.resolveTv(this);
        if (tv.isEmpty()) return;
        TvLink.send(tv, Ucast.payload(Ucast.KEYS.get("mute"), "", "key", "post"), null);
        Tile t = getQsTile();
        if (t == null) return;
        // Kısa bir an "basıldı" görünümü (TV'nin gerçek ses durumu bilinemez)
        t.setState(Tile.STATE_ACTIVE); t.updateTile();
        new android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(() -> {
            Tile x = getQsTile(); if (x != null) { x.setState(Tile.STATE_INACTIVE); x.updateTile(); }
        }, 600);
    }
}
