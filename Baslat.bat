@echo off
title SunGate Cast - Baslatici
cd /d "%~dp0"
call "%~dp0scripts\node-bul.bat" || goto son
node "%~dp0scripts\sungate.js" baslat %*
if not errorlevel 1 exit /b 0
:son
echo.
pause
