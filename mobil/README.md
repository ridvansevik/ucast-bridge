# SunGate Mobil (Android)

Bilgisayar olmadan telefondan Sungate VIP Star Plus HD'ye kumanda ve yayın.

- Arayüz: `app/src/main/assets/www/` (HTML/CSS/JS; değiştirmek kolay)
- TV protokolü (UCast şifrelemesi, UDP 9098 komutları, UDP 8998 keşif): `Ucast.java`, `TvLink.java`
- Telefondaki dosyaları TV'ye sunan HTTP sunucusu (sarma destekli): `MediaServer.java`
- Ekran kapalıyken yayının ve slayt gösterisinin sürmesi: `StreamService.java`
- Uygulama içi tarayıcı (sitedeki videoyu yakalar; eklentinin eşi): `BrowserActivity.java`, `VideoDetect.java`, `assets/browser-hook.js`
- Bilgisayarı uyandırma (Wake-on-LAN) ve bilgisayardaki sunucuyla konuşma: `PcLink.java`

Derleme: Android SDK (platform 34, build-tools 34) ve Gradle 8.7+ ile `gradle assembleRelease`.
Çıktı: `app/build/outputs/apk/release/app-release.apk`. `local.properties` dosyasına `sdk.dir=<Android SDK yolu>` yazın.

`sungate-release.keystore` imza anahtarıdır: güncellemeler aynı anahtarla imzalanmazsa telefon yeni sürümü eskisinin üzerine kurmaz.
