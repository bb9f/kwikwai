@echo off
rem Kwikwai one-click start: start server in a new window, then open the browser
cd /d "%~dp0"
start "Kwikwai server" cmd /k "chcp 65001 >nul & node server.js"
timeout /t 3 /nobreak >nul
start "" "http://127.0.0.1:5178"
