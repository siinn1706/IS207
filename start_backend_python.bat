@echo off
setlocal EnableDelayedExpansion
echo ================================
echo   Starting Backend (FastAPI - legacy, rollback only)
echo ================================
echo.

cd /d "%~dp0\KhoHang_API"
if errorlevel 1 goto :err_dir

where python >nul 2>nul
if errorlevel 1 goto :err_python

set "NEED_INSTALL=0"
if /I "%~1"=="--update" set "NEED_INSTALL=1"

if exist .venv goto :activate_venv
echo Virtual environment not found. Creating...
python -m venv .venv
if errorlevel 1 goto :err_venv
set "NEED_INSTALL=1"
echo.

:activate_venv
echo Activating virtual environment...
call .venv\Scripts\activate
if errorlevel 1 goto :err_activate

if not "!NEED_INSTALL!"=="1" goto :skip_install
echo Installing dependencies from requirements.txt...
pip install -r requirements.txt
if errorlevel 1 goto :err_pip
echo.
goto :check_port

:skip_install
echo Skipping pip install - pass --update to refresh dependencies.
echo.

:check_port
netstat -ano | findstr /R /C:":8000 .*LISTENING" >nul 2>nul
if not errorlevel 1 goto :err_port8000

netstat -ano | findstr /R /C:":8001 .*LISTENING" >nul 2>nul
if not errorlevel 1 goto :err_port8001

netstat -ano | findstr /R /C:":8002 .*LISTENING" >nul 2>nul
if not errorlevel 1 goto :err_port8002

echo Validating JWT_SECRET configuration...
python -B -c "import app.config"
if errorlevel 1 goto :err_jwt

echo Starting FastAPI server (rollback mode, reload disabled)...
echo Server will run at: http://127.0.0.1:8000
echo Docs available at: http://127.0.0.1:8000/docs
echo.
uvicorn app.main:app --host 127.0.0.1 --port 8000
if errorlevel 1 goto :err_uvicorn

pause
endlocal
exit /b 0

:err_dir
echo [ERROR] Failed to enter KhoHang_API directory.
pause
exit /b 1

:err_python
echo [ERROR] Python 3.11+ is required.
pause
exit /b 1

:err_venv
echo [ERROR] Failed to create Python virtual environment.
pause
exit /b 1

:err_activate
echo [ERROR] Failed to activate virtual environment.
pause
exit /b 1

:err_pip
echo [ERROR] pip install failed.
pause
exit /b 1

:err_port8000
echo [ERROR] Port 8000 is already in use - likely by the PHP backend. Stop it before starting FastAPI.
pause
exit /b 1

:err_port8001
echo [ERROR] Port 8001 is already in use - likely by the PHP Workerman realtime server. Close the "KhoHang Realtime (WebSocket)" window before starting FastAPI rollback.
pause
exit /b 1

:err_port8002
echo [ERROR] Port 8002 is already in use - likely by the PHP Workerman internal bridge. Close the "KhoHang Realtime (WebSocket)" window before starting FastAPI rollback.
pause
exit /b 1

:err_jwt
echo.
echo [ERROR] JWT_SECRET is missing, shorter than 32 chars, or uses an example value.
echo Set a strong JWT_SECRET in KhoHang_API\.env.
echo Example generator:
echo   python -c "import secrets; print(secrets.token_urlsafe(48))"
pause
exit /b 1

:err_uvicorn
echo [ERROR] FastAPI server exited with an error.
pause
exit /b 1
