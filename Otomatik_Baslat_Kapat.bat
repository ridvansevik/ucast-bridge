@echo off
title SunGate Cast - Otomatik Baslatmayi Kapat
cd /d "%~dp0"
call "%~dp0scripts\node-bul.bat" || goto son
node "%~dp0scripts\sungate.js" otomatik kapat
:son
echo.
pause
