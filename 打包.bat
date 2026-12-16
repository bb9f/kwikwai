@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo Building For_Lecture portable package...
echo.
node scripts\build-portable.mjs
echo.
pause
