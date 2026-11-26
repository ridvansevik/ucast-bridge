@echo off
title SunGate Cast - Durdur
cd /d "%~dp0"
call "%~dp0scripts\node-bul.bat" || goto son
node "%~dp0scripts\sungate.js" durdur
:son
timeout /t 4 >nul
