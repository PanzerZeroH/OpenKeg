@echo off
"%~dp0runtime\node.exe" "%~dp0src\launcher.mjs" %*
if not errorlevel 1 exit /b 0
pause
exit /b 1
