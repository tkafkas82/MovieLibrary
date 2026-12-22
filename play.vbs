' Movie Library - handler for "movielib-play:" links (Windows).
' The web page opens a movielib-play:<escaped path> link; the browser runs this
' script. Because it is started BY the browser (the window you're using), Windows
' lets the video player come to the front. The helper can't do that: it runs
' hidden in the background, and Windows blocks background apps from taking focus.
' Installed automatically by the helper at startup (or by setup-player-focus.bat).
' Only opens existing video files.
' movielib-play:reveal:<escaped path> instead shows the file selected in Explorer
' (brought to the front for the same reason).
Option Explicit
Dim url, p, fso, ext, reveal
If WScript.Arguments.Count = 0 Then WScript.Quit 1
url = WScript.Arguments(0)
p = Mid(url, InStr(url, ":") + 1)
reveal = (LCase(Left(p, 7)) = "reveal:")
If reveal Then p = Mid(p, 8)
If Right(p, 1) = "/" Then p = Left(p, Len(p) - 1)
p = Unescape(p)
Set fso = CreateObject("Scripting.FileSystemObject")
ext = LCase(fso.GetExtensionName(p))
If ext = "" Or InStr("|mkv|mp4|avi|m4v|mov|wmv|ts|m2ts|webm|mpg|mpeg|flv|divx|ogm|", "|" & ext & "|") = 0 Then WScript.Quit 2
If Not fso.FileExists(p) Then WScript.Quit 3
If reveal Then
  CreateObject("Shell.Application").ShellExecute "explorer.exe", "/select,""" & p & """", "", "open", 1
  WScript.Quit 0
End If
' Prefer VLC: full screen, Greek subtitles when the file has a Greek track,
' and auto-resume from where you left off (--qt-continue=2 = always).
Dim sh, vlc, d
Set sh = CreateObject("WScript.Shell")
vlc = ""
For Each d In Array(sh.ExpandEnvironmentStrings("%ProgramFiles%"), sh.ExpandEnvironmentStrings("%ProgramFiles(x86)%"))
  If vlc = "" And fso.FileExists(d & "\VideoLAN\VLC\vlc.exe") Then vlc = d & "\VideoLAN\VLC\vlc.exe"
Next
If vlc <> "" Then
  CreateObject("Shell.Application").ShellExecute vlc, "--fullscreen --sub-language=el,gre,ell --qt-continue=2 """ & p & """", "", "open", 1
Else
  CreateObject("Shell.Application").ShellExecute p, "", "", "open", 1
End If
