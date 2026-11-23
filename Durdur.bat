@echo off
title SunGate Cast - Durdur
cd /d "%~dp0"
echo SunGate sunucusu durduruluyor...
rem Sadece BU klasordeki bekci.js ve server.js'i (tam yoluyla) calistiran node sureclerini ve
rem alt sureclerini (ffmpeg) kapatir. Bilgisayardaki baska Node projelerine dokunmaz.
rem Once bekci kapatilir; yoksa kapatilan sunucuyu hemen yeniden baslatir.
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$bekci = [IO.Path]::GetFullPath('%~dp0scripts\bekci.js').ToLower();" ^
  "$server = [IO.Path]::GetFullPath('%~dp0server.js').ToLower();" ^
  "$find = { param($t) Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -and $_.CommandLine.ToLower().Contains($t) } };" ^
  "$n = 0;" ^
  "foreach ($x in @(& $find $bekci)) { taskkill /PID $x.ProcessId /T /F | Out-Null; $n++ };" ^
  "Start-Sleep -Milliseconds 500;" ^
  "foreach ($x in @(& $find $server)) { taskkill /PID $x.ProcessId /T /F | Out-Null; $n++ };" ^
  "if ($n -eq 0) { Write-Host 'Calisan SunGate sunucusu bulunamadi.' } else { Write-Host ('Tamam: SunGate durduruldu (' + $n + ' surec).') }"
echo.
pause
