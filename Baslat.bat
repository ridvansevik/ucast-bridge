@echo off
title SunGate Cast - Baslatici
color 0A
cd /d "%~dp0"

echo ===================================================
echo     SunGate Cast - TV Yansitma Sistemi
echo ===================================================
echo.

rem Ayarlardaki portu oku (yoksa 3000)
set "PORT=3000"
for /f "delims=" %%p in ('node -p "try{require('./config.json').serverPort||3000}catch(e){3000}" 2^>nul') do set "PORT=%%p"

rem Sunucu zaten calisiyorsa (ornegin arka planda) ikinci kez baslatma, sadece tarayiciyi ac
powershell -NoProfile -Command "try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 http://localhost:%PORT%/api/health | Out-Null; exit 0 } catch { exit 1 }"
if not errorlevel 1 (
  echo SunGate zaten calisiyor. Tarayici aciliyor...
  start http://localhost:%PORT%
  timeout /t 3 >nul
  exit /b
)

echo [1/2] Tarayici aciliyor...
start http://localhost:%PORT%

echo [2/2] Sunucu baslatiliyor...
echo Lutfen yayin izlerken bu siyah pencereyi KAPATMAYIN!
echo.
node "%~dp0server.js"

echo.
echo Sunucu kapandi veya bir hata olustu.
pause
