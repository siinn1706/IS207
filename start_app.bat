@echo off
setlocal EnableDelayedExpansion
echo ================================
echo   Starting Full Application
echo ================================
echo.
echo Starting Backend (PHP / Laravel)...
echo.

start "Backend (PHP)" cmd /k "%~dp0start_backend.bat"

echo Waiting for backend HTTP API at http://127.0.0.1:8000/ ...
set "BACKEND_READY=0"
for /L %%I in (1,1,15) do (
    curl -fsS --max-time 2 http://127.0.0.1:8000/ >nul 2>nul
    if not errorlevel 1 (
        set "BACKEND_READY=1"
        goto :backend_ready
    )
    timeout /t 2 /nobreak >nul
)

:backend_ready
if "!BACKEND_READY!"=="0" goto :err_backend_timeout

echo Backend is ready. Starting Frontend (Tauri)...
start "Frontend (Tauri)" cmd /k "%~dp0start_frontend.bat"

echo.
echo Both servers are running in separate windows.
echo Close this window or press any key to exit.
pause >nul
endlocal
exit /b 0

:err_backend_timeout
echo [ERROR] Backend did not become ready on http://127.0.0.1:8000/ within 30 seconds.
echo Check the "Backend (PHP)" window for configuration or port errors before starting the frontend.
pause
exit /b 1
