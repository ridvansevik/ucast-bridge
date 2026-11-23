@echo off
title SunGate Cast - Otomatik Baslatmayi Ac
cd /d "%~dp0"
echo ===================================================
echo   SunGate Cast - Windows acilinca otomatik baslat
echo ===================================================
echo.
echo Baslangic klasorune bir kisayol eklenecek. Bilgisayar her acildiginda
echo SunGate sunucusu arka planda (pencere olmadan) baslar.
echo Kapatmak icin: Otomatik_Baslat_Kapat.bat   Durdurmak icin: Durdur.bat
echo.
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$s = (New-Object -ComObject WScript.Shell).CreateShortcut([Environment]::GetFolderPath('Startup') + '\SunGate Cast.lnk');" ^
  "$s.TargetPath = 'wscript.exe';" ^
  "$s.Arguments = '\"%~dp0SunGate_Arkaplan.vbs\"';" ^
  "$s.WorkingDirectory = '%~dp0';" ^
  "$s.Description = 'SunGate Cast sunucusu (arka plan)';" ^
  "$s.Save()"
if errorlevel 1 goto hata

echo Tamam: Otomatik baslatma ACIK.
echo.
set "HEMEN="
set /p HEMEN="Sunucuyu simdi de arka planda baslatayim mi? (E/H): "
if /i "%HEMEN%"=="E" (
  wscript "%~dp0SunGate_Arkaplan.vbs"
  echo Baslatildi. Tarayicidan http://localhost:3000 adresine girin.
)
goto son

:hata
echo HATA: Kisayol olusturulamadi.

:son
echo.
pause
