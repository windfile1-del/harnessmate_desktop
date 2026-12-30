@echo off
call "%~dp0Start-HarnessMate.cmd" --watch-plugins %*
exit /b %errorlevel%
