' Movie Library - handler for "movielib-play:" links (Windows).
' The web page opens a movielib-play:<escaped path> link; the browser runs this
' script. Because it is started BY the browser (the window you're using), Windows
' lets the video player come to the front. The helper can't do that: it runs
' hidden in the background, and Windows blocks background apps from taking focus.
' Installed by setup-player-focus.bat. Only opens existing video files.
Option Explicit
Dim url, p, fso, ext
If WScript.Arguments.Count = 0 Then WScript.Quit 1
url = WScript.Arguments(0)
p = Mid(url, InStr(url, ":") + 1)
If Right(p, 1) = "/" Then p = Left(p, Len(p) - 1)
p = Unescape(p)
Set fso = CreateObject("Scripting.FileSystemObject")
ext = LCase(fso.GetExtensionName(p))
If ext = "" Or InStr("|mkv|mp4|avi|m4v|mov|wmv|ts|m2ts|webm|mpg|mpeg|flv|divx|ogm|", "|" & ext & "|") = 0 Then WScript.Quit 2
If Not fso.FileExists(p) Then WScript.Quit 3
CreateObject("Shell.Application").ShellExecute p, "", "", "open", 1
