package com.sungate.cast;

import java.io.ByteArrayOutputStream;

/**
 * Basit MPEG-TS yazıcı: H.264 görüntü (PID 0x100) + isteğe bağlı AAC ses (PID 0x101, ADTS).
 * Uydu alıcısı canlı yayını (IPTV gibi) MPEG-TS olarak en sorunsuz açar; Android'in MediaMuxer'ı
 * TS yazamadığı için paketler burada elle oluşturulur. Android'e bağımlı değildir (masaüstünde test edilir).
 *
 * Her çağrı tek bir "parça" döndürür (bir kare veya bir ses çerçevesi). Anahtar karelerden önce
 * PAT/PMT tekrar yazılır; yayına sonradan bağlanan TV ilk anahtar kareden başlayabilir.
 */
public final class TsMuxer {
    static final int PID_PMT = 0x1000, PID_VIDEO = 0x100, PID_AUDIO = 0x101;
    private final boolean hasAudio;
    private int ccPat, ccPmt, ccVideo, ccAudio;

    public TsMuxer(boolean hasAudio) { this.hasAudio = hasAudio; }

    public boolean hasAudio() { return hasAudio; }

    /** Tablolar (PAT + PMT): her anahtar karede yazılır */
    public byte[] tables() {
        ByteArrayOutputStream o = new ByteArrayOutputStream(376);
        // PAT: program 1 → PMT
        byte[] pat = section(0x00, 0x0001, new byte[]{0x00, 0x01, (byte) (0xE0 | (PID_PMT >> 8)), (byte) (PID_PMT & 0xFF)}, null);
        o.write(psiPacket(0x0000, pat, ccPat++), 0, 188);
        // PMT
        ByteArrayOutputStream es = new ByteArrayOutputStream();
        es.write(0x1B); es.write(0xE0 | (PID_VIDEO >> 8)); es.write(PID_VIDEO & 0xFF); es.write(0xF0); es.write(0x00);
        if (hasAudio) { es.write(0x0F); es.write(0xE0 | (PID_AUDIO >> 8)); es.write(PID_AUDIO & 0xFF); es.write(0xF0); es.write(0x00); }
        byte[] pmtHead = new byte[]{(byte) (0xE0 | (PID_VIDEO >> 8)), (byte) (PID_VIDEO & 0xFF), (byte) 0xF0, 0x00}; // PCR PID, program_info_length 0
        byte[] pmt = section(0x02, 0x0001, pmtHead, es.toByteArray());
        o.write(psiPacket(PID_PMT, pmt, ccPmt++), 0, 188);
        ccPat &= 15; ccPmt &= 15;
        return o.toByteArray();
    }

    /**
     * Bir H.264 karesi (Annex B, 00 00 00 01 başlangıçlı). Anahtar karede SPS/PPS (config) başa eklenmeli.
     * @param ptsUs mikro saniye (yayın başından)
     */
    public byte[] video(byte[] annexB, long ptsUs, boolean key, byte[] config) {
        ByteArrayOutputStream es = new ByteArrayOutputStream(annexB.length + 64);
        es.write(0); es.write(0); es.write(0); es.write(1); es.write(0x09); es.write(0xF0); // AUD (erişim birimi ayracı)
        if (key && config != null) es.write(config, 0, config.length);
        es.write(annexB, 0, annexB.length);
        long pts90 = ptsUs * 9 / 100;
        byte[] pes = pes(0xE0, es.toByteArray(), pts90, false);
        ByteArrayOutputStream o = new ByteArrayOutputStream(pes.length / 184 * 188 + 600);
        if (key) { byte[] t = tables(); o.write(t, 0, t.length); }
        packetize(o, PID_VIDEO, pes, key, pts90 - 9000 /* PCR 100 ms geride */, true);
        return o.toByteArray();
    }

    /** Bir AAC çerçevesi (ADTS başlığıyla birlikte) */
    public byte[] audio(byte[] adts, long ptsUs) {
        long pts90 = ptsUs * 9 / 100;
        byte[] pes = pes(0xC0, adts, pts90, true);
        ByteArrayOutputStream o = new ByteArrayOutputStream(pes.length / 184 * 188 + 188);
        packetize(o, PID_AUDIO, pes, false, -1, false);
        return o.toByteArray();
    }

    /** 7 baytlık ADTS başlığı (MediaCodec ham AAC verir; TS'de ADTS gerekir). AAC-LC. */
    public static byte[] adts(byte[] raw, int sampleRate, int channels) {
        int[] rates = {96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350};
        int fi = 4;
        for (int i = 0; i < rates.length; i++) if (rates[i] == sampleRate) { fi = i; break; }
        int len = raw.length + 7;
        byte[] o = new byte[len];
        o[0] = (byte) 0xFF; o[1] = (byte) 0xF1;
        o[2] = (byte) (((2 - 1) << 6) | (fi << 2) | (channels >> 2));
        o[3] = (byte) (((channels & 3) << 6) | (len >> 11));
        o[4] = (byte) ((len >> 3) & 0xFF);
        o[5] = (byte) (((len & 7) << 5) | 0x1F);
        o[6] = (byte) 0xFC;
        System.arraycopy(raw, 0, o, 7, raw.length);
        return o;
    }

    // ── iç yardımcılar ──

    private static byte[] pes(int streamId, byte[] es, long pts90, boolean sized) {
        int hdr = 14;
        byte[] p = new byte[hdr + es.length];
        p[0] = 0; p[1] = 0; p[2] = 1; p[3] = (byte) streamId;
        int pesLen = es.length + 8;
        if (!sized || pesLen > 0xFFFF) pesLen = 0; // görüntüde 0 = sınırsız (izinli)
        p[4] = (byte) (pesLen >> 8); p[5] = (byte) pesLen;
        p[6] = (byte) 0x80;            // '10' işareti
        p[7] = (byte) 0x80;            // yalnız PTS
        p[8] = 5;                      // başlık uzunluğu
        pts90 &= 0x1FFFFFFFFL;
        p[9] = (byte) (0x21 | ((pts90 >> 29) & 0x0E));
        p[10] = (byte) (pts90 >> 22);
        p[11] = (byte) (0x01 | ((pts90 >> 14) & 0xFE));
        p[12] = (byte) (pts90 >> 7);
        p[13] = (byte) (0x01 | ((pts90 << 1) & 0xFE));
        System.arraycopy(es, 0, p, hdr, es.length);
        return p;
    }

    private void packetize(ByteArrayOutputStream o, int pid, byte[] pes, boolean randomAccess, long pcr90, boolean video) {
        int pos = 0;
        boolean first = true;
        byte[] pkt = new byte[188];
        while (pos < pes.length) {
            int left = pes.length - pos;
            boolean withPcr = first && pcr90 >= 0;
            int afMin = first && (withPcr || randomAccess) ? (withPcr ? 8 : 2) : 0; // uyarlama alanı (adaptation field) boyutu
            int room = 184 - afMin;
            int payload = Math.min(room, left);
            int stuff = room - payload;          // son pakette boşluk: uyarlama alanıyla doldurulur
            int afLen = afMin + stuff;            // toplam uyarlama alanı (uzunluk baytı dahil)
            if (afMin == 0 && stuff == 1) afLen = 1; // yalnız uzunluk baytı (0)
            int cc = video ? ccVideo : ccAudio;
            pkt[0] = 0x47;
            pkt[1] = (byte) ((first ? 0x40 : 0) | (pid >> 8));
            pkt[2] = (byte) pid;
            pkt[3] = (byte) ((afLen > 0 ? 0x30 : 0x10) | (cc & 15));
            if (video) ccVideo = (ccVideo + 1) & 15; else ccAudio = (ccAudio + 1) & 15;
            int i = 4;
            if (afLen > 0) {
                pkt[i++] = (byte) (afLen - 1);
                if (afLen > 1) {
                    int flags = 0;
                    if (first && randomAccess) flags |= 0x40;
                    if (withPcr) flags |= 0x10;
                    pkt[i++] = (byte) flags;
                    if (withPcr) {
                        long b = pcr90 & 0x1FFFFFFFFL;
                        pkt[i++] = (byte) (b >> 25); pkt[i++] = (byte) (b >> 17); pkt[i++] = (byte) (b >> 9); pkt[i++] = (byte) (b >> 1);
                        pkt[i++] = (byte) (((b & 1) << 7) | 0x7E); pkt[i++] = 0;
                    }
                    while (i < 4 + afLen) pkt[i++] = (byte) 0xFF;
                }
            }
            System.arraycopy(pes, pos, pkt, i, payload);
            pos += payload;
            o.write(pkt, 0, 188);
            first = false;
        }
    }

    private static byte[] psiPacket(int pid, byte[] section, int cc) {
        byte[] p = new byte[188];
        java.util.Arrays.fill(p, (byte) 0xFF);
        p[0] = 0x47; p[1] = (byte) (0x40 | (pid >> 8)); p[2] = (byte) pid; p[3] = (byte) (0x10 | (cc & 15));
        p[4] = 0; // pointer_field
        System.arraycopy(section, 0, p, 5, section.length);
        return p;
    }

    /** PSI bölümü: başlık + gövde + CRC32 */
    private static byte[] section(int tableId, int ext, byte[] body1, byte[] body2) {
        int bodyLen = body1.length + (body2 == null ? 0 : body2.length);
        int secLen = 5 + bodyLen + 4;
        byte[] s = new byte[3 + secLen];
        s[0] = (byte) tableId;
        s[1] = (byte) (0xB0 | (secLen >> 8)); s[2] = (byte) secLen;
        s[3] = (byte) (ext >> 8); s[4] = (byte) ext;
        s[5] = (byte) 0xC1; s[6] = 0; s[7] = 0;
        System.arraycopy(body1, 0, s, 8, body1.length);
        if (body2 != null) System.arraycopy(body2, 0, s, 8 + body1.length, body2.length);
        int crc = crc32(s, 0, s.length - 4);
        int n = s.length;
        s[n - 4] = (byte) (crc >> 24); s[n - 3] = (byte) (crc >> 16); s[n - 2] = (byte) (crc >> 8); s[n - 1] = (byte) crc;
        return s;
    }

    private static int crc32(byte[] d, int off, int len) {
        int crc = 0xFFFFFFFF;
        for (int i = off; i < off + len; i++) {
            crc ^= (d[i] & 0xFF) << 24;
            for (int k = 0; k < 8; k++) crc = (crc & 0x80000000) != 0 ? (crc << 1) ^ 0x04C11DB7 : crc << 1;
        }
        return crc;
    }
}
