@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo YouTube "Yansit" dugmesi icin gerekli bilesen kuruluyor (yt-cast-receiver)...
echo Bu bilesen acik kaynaklidir: https://github.com/patrickkfkan/yt-cast-receiver
echo.
call npm install --prefix vendor\ytcr yt-cast-receiver@2.1.0 --no-audit --no-fund
if errorlevel 1 (
  echo.
  echo Kurulum basarisiz. Internet baglantisini kontrol edip tekrar deneyin.
  pause
  exit /b 1
)
echo.
echo Kuruldu. SunGate'i yeniden baslatin (Durdur.bat, sonra Baslat.bat).
echo Windows guvenlik duvari sorarsa "Ozel aglar" icin izin verin.
pause
