@echo off
rem SunGate: Node.js'i bulur; yoksa kurmayi onerir. Bulunursa errorlevel 0.
rem Diger .bat dosyalari "call" ile cagirir (PATH degisikligi onlara da gecer).
where node >nul 2>nul && goto surum
if exist "%ProgramFiles%\nodejs\node.exe" (
  set "PATH=%ProgramFiles%\nodejs;%PATH%"
  goto surum
)
echo.
echo  Node.js bulunamadi. SunGate'in calismasi icin gerekli (ucretsiz).
where winget >nul 2>nul || goto elle
set "CEVAP="
set /p CEVAP="  Simdi kurulsun mu? [E/h] "
if /i "%CEVAP%"=="h" goto elle
if /i "%CEVAP%"=="hayir" goto elle
winget install -e --id OpenJS.NodeJS.LTS
if exist "%ProgramFiles%\nodejs\node.exe" set "PATH=%ProgramFiles%\nodejs;%PATH%"
where node >nul 2>nul && goto surum

:elle
echo.
echo  https://nodejs.org adresinden "LTS" surumunu indirip kurun,
echo  sonra bu dosyayi yeniden acin.
start "" "https://nodejs.org/tr/download"
exit /b 1

:surum
node -e "process.exit(+process.versions.node.split('.')[0]>=18?0:1)"
if errorlevel 1 (
  echo.
  echo  Node.js surumu cok eski; en az 18 gerekli. https://nodejs.org adresinden LTS surumunu kurun.
  start "" "https://nodejs.org/tr/download"
  exit /b 1
)
exit /b 0
