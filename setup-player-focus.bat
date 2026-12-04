@echo off
REM ==========================================================================
REM  Movie Library - one-time setup so the video player (e.g. VLC) comes to the
REM  front when you press Play. Registers the "movielib-play:" link type for
REM  your user only (no admin needed). Then in the app: Settings ->
REM  "Bring the player to the front" -> Save.
REM ==========================================================================
setlocal
set "DIR=%LOCALAPPDATA%\MovieLibrary"
if not exist "%DIR%" mkdir "%DIR%"
copy /Y "%~dp0play.vbs" "%DIR%\play.vbs" >nul || (echo Could not copy play.vbs & pause & exit /b 1)
reg add "HKCU\Software\Classes\movielib-play" /ve /d "URL:Movie Library Play" /f >nul
reg add "HKCU\Software\Classes\movielib-play" /v "URL Protocol" /d "" /f >nul
reg add "HKCU\Software\Classes\movielib-play\shell\open\command" /ve /d "\"%SystemRoot%\System32\wscript.exe\" \"%DIR%\play.vbs\" \"%%1\"" /f >nul
echo Done. Now open Movie Library - Settings - tick "Bring the player to the front" - Save.
echo The first time you press Play, your browser asks to open the link: tick
echo "Always allow" and click Open.
pause
endlocal
