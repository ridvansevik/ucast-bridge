' SunGate Cast - sunucuyu siyah pencere OLMADAN arka planda baslatir (otomatik baslatma kullanir).
' Eksik paketleri kurar, sunucuyu bekciyle baslatir. Sunucu ciktilari: veri\logs\sunucu.log
' Baslaticinin kendi ciktilari: veri\logs\baslatici.log      Durdurmak icin: Durdur.bat
Option Explicit
Dim fso, sh, dir, dataDir, logDir
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")

' Bu dosya scripts\ icinde; proje klasoru bir ust klasor
dir = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
dataDir = dir & "\veri"
logDir = dataDir & "\logs"
If Not fso.FolderExists(dataDir) Then fso.CreateFolder(dataDir)
If Not fso.FolderExists(logDir) Then fso.CreateFolder(logDir)

sh.CurrentDirectory = dir
' 0 = pencere gizli, False = bitmesini bekleme
sh.Run "cmd /c node """ & dir & "\scripts\sungate.js"" baslat --arkaplan --tarayici-yok --sorma > """ & logDir & "\baslatici.log"" 2>&1", 0, False
