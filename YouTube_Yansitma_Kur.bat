@echo off
title SunGate Cast - YouTube Yansit Kurulumu
cd /d "%~dp0"
call "%~dp0scripts\node-bul.bat" || goto son
node "%~dp0scripts\sungate.js" youtube-kur
:son
echo.
pause
