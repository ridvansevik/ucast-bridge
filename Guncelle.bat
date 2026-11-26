@echo off
title SunGate Cast - Guncelle
cd /d "%~dp0"
call "%~dp0scripts\node-bul.bat" || goto son
node "%~dp0scripts\sungate.js" guncelle
:son
echo.
pause
