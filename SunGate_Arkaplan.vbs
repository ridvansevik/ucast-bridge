' SunGate Cast - sunucuyu siyah pencere OLMADAN arka planda baslatir (otomatik baslatma kullanir).
' Eksik paketleri kurar, sunucuyu bekciyle baslatir. Sunucu ciktilari: logs\sunucu.log
' Baslaticinin kendi ciktilari: logs\baslatici.log      Durdurmak icin: Durdur.bat
Option Explicit
Dim fso, sh, dir, logDir
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")

dir = fso.GetParentFolderName(WScript.ScriptFullName)
logDir = dir & "\logs"
If Not fso.FolderExists(logDir) Then fso.CreateFolder(logDir)

sh.CurrentDirectory = dir
' 0 = pencere gizli, False = bitmesini bekleme
sh.Run "cmd /c node """ & dir & "\scripts\sungate.js"" baslat --arkaplan --tarayici-yok --sorma > """ & logDir & "\baslatici.log"" 2>&1", 0, False
