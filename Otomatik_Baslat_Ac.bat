@echo off
title SunGate Cast - Otomatik Baslatmayi Ac
cd /d "%~dp0"
call "%~dp0scripts\node-bul.bat" || goto son
node "%~dp0scripts\sungate.js" otomatik ac
:son
echo.
pause
