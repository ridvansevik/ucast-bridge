@echo off
title SunGate Cast - Otomatik Baslatmayi Kapat
set "LNK=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\SunGate Cast.lnk"
if exist "%LNK%" (
  del "%LNK%"
  echo Tamam: Otomatik baslatma KAPALI. Calisan sunucuyu durdurmak icin Durdur.bat kullanin.
) else (
  echo Otomatik baslatma zaten kapali.
)
echo.
pause
