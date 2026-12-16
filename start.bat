@echo off
rem For_Lecture one-click start: start server in a new window, then open the browser
cd /d "%~dp0"
start "For_Lecture server" cmd /k "chcp 65001 >nul & node server.js"
timeout /t 3 /nobreak >nul
start "" "http://127.0.0.1:5178"
