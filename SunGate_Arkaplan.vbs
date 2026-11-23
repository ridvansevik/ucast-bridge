' SunGate Cast - sunucuyu siyah pencere OLMADAN arka planda baslatir.
' Ciktilar logs\sunucu.log dosyasina yazilir (5 MB'i gecince eski dosya .old olur).
' Durdurmak icin: Durdur.bat
Option Explicit
Dim fso, sh, dir, logDir, logFile, f
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")

dir = fso.GetParentFolderName(WScript.ScriptFullName)
logDir = dir & "\logs"
logFile = logDir & "\sunucu.log"
If Not fso.FolderExists(logDir) Then fso.CreateFolder(logDir)

' Gunluk cok buyuduyse eskisini kenara al
If fso.FileExists(logFile) Then
    Set f = fso.GetFile(logFile)
    If f.Size > 5242880 Then
        If fso.FileExists(logFile & ".old") Then fso.DeleteFile(logFile & ".old")
        f.Move logFile & ".old"
    End If
End If

sh.CurrentDirectory = dir
' 0 = pencere gizli, False = bitmesini bekleme
' Bekci (scripts\bekci.js) sunucuyu calistirir; cokerse otomatik yeniden baslatir.
' Tam yoluyla calistirilir ki Durdur.bat sadece bu surecleri bulup kapatabilsin.
sh.Run "cmd /c node """ & dir & "\scripts\bekci.js"" >> """ & logFile & """ 2>&1", 0, False
