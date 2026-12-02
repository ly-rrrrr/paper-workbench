@echo off
rem Paper workbench launcher: double-click to start, close this window to stop.
cd /d "%~dp0"
where py >nul 2>nul
if %errorlevel%==0 (
  py -3 app\server.py %*
  goto end
)
where python >nul 2>nul
if %errorlevel%==0 (
  python app\server.py %*
  goto end
)
echo Python 3 was not found. Install it from https://www.python.org/downloads/ (tick "Add python.exe to PATH"), or download PaperWorkbench.exe from the GitHub Releases page.
:end
pause
