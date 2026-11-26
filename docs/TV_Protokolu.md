# TV protokolü (UCast)

Bu belge, UCast alıcısıyla nasıl konuşulduğunu anlatır: hangi komut hangi biçimde, hangi porta gider.
Protokol markaya bağlı değildir. Sungate VIP Star Plus HD'de (`dvb_ucast_512M`) denenmiştir, UCast alıcısı olan
başka cihazlarda da aynı olması beklenir. Cihaza göre değişebilenler README'deki "Hangi cihazlarla çalışır?" bölümündedir.
Bilgisayar tarafı ve telefon uygulaması bu sözleşmeyi aynen uygular. Biri değişirse diğeri de
değişmelidir.

| Taraf | Dosyalar |
|---|---|
| Bilgisayar (Node) | `src/services/TvService.js` (giriş kapısı), `src/NetworkUtils.js` (UDP taşıyıcı), `src/Crypto.js` (şifreleme ve paketler) |
| Telefon (Java) | `mobil/.../Ucast.java` (şifreleme ve paketler), `mobil/.../TvLink.java` (gönderme ve keşif) |

## Portlar

| Port | Yön | Ne için |
|---|---|---|
| UDP 9098 | bilgisayar → TV | Komutlar. TV beacon'da başka bir `s_port` bildirirse o kullanılır. |
| UDP 8998 | TV → ağ | Beacon: TV birkaç saniyede bir kendini duyurur (keşif). |
| `dvb_s_port` | bilgisayar → TV | Uydu kanal komutları. Beacon'da varsa kullanılır, `0` ise TV bu özelliği desteklemez. |
| TCP 9891 | bilgisayar → TV | Uydu kanalının canlı akışı: `http://<tv>:9891/live/<kanal>` |

## Şifreleme

Her paket bir JSON metnidir ve aynı yöntemle şifrelenir (`Crypto.encrypt`, `Ucast.encrypt`):

1. JSON metni UTF-8 baytlarına çevrilir.
2. Rastgele 11 karakterlik bir anahtar üretilir (harf ve rakam).
3. Her bayt, anahtarın `i % 11`. karakteriyle XOR'lanır.
4. Sonuç Base64'e çevrilir ve anahtar sonuna eklenir.
5. Karakterler takas edilir: `[0] ↔ [son]` ve `[2] ↔ [son-2]`.
6. Başına `json=` eklenir.

Çözme bu adımların tersidir (`Crypto.decrypt`). Beacon paketleri de aynı biçimdedir.

## Komut paketi

```json
{ "url": "<adres>", "name": "<başlık>", "len": <url uzunluğu>, "type": "<tür>", "use": "<kullanım>" }
```

| İş | `type` | `use` | `url` | Node | Java |
|---|---|---|---|---|---|
| Video oynat | `video` | `play` | video adresi | `buildPlayPayload` | `Ucast.payload(url, ad, "video", "play")` |
| Uzun video adresi (> 700 karakter) | `video` | `down` | TV'nin GET yapacağı kısa `/down/<anahtar>` adresi | `buildDownPayload` | aynı |
| Müzik | `music` | `play` | ses adresi | `buildMusicPayload` | aynı |
| Resim | `imag` | `play` | resim adresi | `buildImagePayload` | aynı |
| IPTV listesi | `m3u` | `down` | M3U adresi | `buildM3uPayload` | aynı |
| Kumanda tuşu | `key` | `post` | `/api/ir/<tuş>` (bkz. `NetworkUtils.IR_COMMANDS`) | `buildKeyPayload` | `Ucast.KEYS` |

Resim türü `image` değil, `imag` yazılır. TV böyle bekler.

Uydu kanal komutları farklı biçimdedir (`/api/dvb/tune`, `server.js`):
`{ "name": "/json/channel/handle/switch" | "/json/channel/check/lock", "cid", "cname", "handle", "tp", "url" }`.
Bu paketler `TvService.sendRaw(ip, paket, dvb_s_port)` ile gönderilir.

## Kumanda tuşları

Tam liste `NetworkUtils.IR_COMMANDS` içinde (47 tuş) ve `GET /api/remote/commands` ile alınabilir.
Tuş adı API'de kullanılır (`play`, `volume_up`…), değeri TV'ye gider (`/api/ir/play`,
`/api/ir/volumn_up`…). Bazı değerlerdeki yazım hataları (`volumn`) TV'nin kendi yazımıdır;
düzeltilmemelidir.

## Beacon (keşif)

TV'nin 8998'e yaydığı şifreli JSON'dan okunan alanlar:

| Alan | Anlamı |
|---|---|
| `name` | Cihaz adı |
| `s_port` | Komut portu (yoksa 9098) |
| `dvb_s_port` | Uydu kanal komut portu (0 = yok) |
| `uuid`, `version`, `appstore` | Bilgi amaçlı |

Paketin gönderen adresi TV'nin IP'sidir. `discoverTVs(ms)` son 30 saniyede sinyal veren cihazları döndürür.

## Hedef seçimi

`TvService` komutun hangi TV'ye gideceğine şu sırayla karar verir:

1. İstekte verilen adres.
2. Son kullanılan TV. Bu, ayarlardan girilen ya da yeni keşfedilen TV'dir (`tvService.lastIp`).
3. Ayarlardaki `defaultTvIp`.
4. Yedek değer. Kumanda için `255.255.255.255` kullanılır.

Video gönderilirken (`chooseTarget`) ek kurallar uygulanır:

- Verilen adres ayarlara kaydedilir. `127.x` adresleri kaydedilmez.
- Hiç adres yoksa 2 saniye boyunca ağda TV aranır.

Adres boşsa ya da `255.255.255.255` ise taşıyıcı şöyle davranır:

- Bir TV daha önce görüldüyse en son sinyal veren TV'ye gönderir.
- Hiç TV görülmediyse paketi alt ağdaki bütün adreslere tek tek gönderir ("sweep").

## Taşıyıcı arayüzü

`TvService` protokolü kendisi uygulamaz, ona verilen taşıyıcıyı çağırır. Bugünkü taşıyıcı
`NetworkUtils`'tir. Başka bir taşıyıcı da aynı fonksiyonları sağlarsa takılabilir: testteki sahte
taşıyıcı ya da ileride telefon üzerinden ileten bir köprü gibi.

```
castToTV(ip, url, title, port, downUrl)   castMusicToTV(ip, url, title)
castImageToTV(ip, url, title)             castM3uToTV(ip, url, title)
sendKeyToTV(ip, key)                      sendRawPayload(ip, payload, port)
discoverTVs(ms) → [{ ip, name, s_port, dvb_s_port, … }]
getDiscoveredDevices()                    resolveTvPort(ip)
getLocalIp(tvIp)                          IR_COMMANDS
onDevice(fn) → abonelikten çıkma (isteğe bağlı)
```

Testler (`test/tv.test.js`) sahte taşıyıcı kullanır, gerçek TV'ye hiçbir paket gitmez.
