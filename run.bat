@echo off
REM Double-click this to launch the app in development mode.
REM A console window opens with the app's logs; close the app window
REM (or this console) to quit.
cd /d "%~dp0"
title Disc Pipeline (dev)
echo Starting Disc Pipeline...
call npm start
echo.
echo App closed. You can close this window.
pause >nul
