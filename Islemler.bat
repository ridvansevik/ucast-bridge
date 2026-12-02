@echo off
title SunGate Cast - Islemler
cd /d "%~dp0"
call "%~dp0scripts\node-bul.bat" || goto son
node "%~dp0scripts\sungate.js" islemler
:son
echo.
pause
