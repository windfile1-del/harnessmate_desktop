@echo off
setlocal
if exist "%SystemRoot%\System32\chcp.com" "%SystemRoot%\System32\chcp.com" 65001 >nul
pushd "%~dp0" || exit /b 1
node scripts\start-desktop.mjs %*
set "result=%ERRORLEVEL%"
popd
if not "%result%"=="0" pause
exit /b %result%
