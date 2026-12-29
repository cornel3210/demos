@echo off
cd /d "%~dp0"
if not exist ".venv\Scripts\python.exe" (
    python -m venv .venv
    if errorlevel 1 goto failed
)
".venv\Scripts\python.exe" -m pip install -r requirements.txt
if errorlevel 1 goto failed
echo Setup complete. Double-click Start-Recorder.cmd to launch.
pause
exit /b 0
:failed
echo Setup failed. See the error above. Install Python 3.11 or newer with Tkinter.
pause
exit /b 1
