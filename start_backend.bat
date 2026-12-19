@echo off
setlocal EnableDelayedExpansion
echo ================================
echo   Starting Backend (PHP / Laravel)
echo ================================
echo.

cd /d "%~dp0\KhoHang_API\php"
if errorlevel 1 goto :err_dir

where php >nul 2>nul
if errorlevel 1 goto :err_php

where composer >nul 2>nul
if errorlevel 1 goto :err_composer

if exist vendor goto :check_env
echo Installing PHP dependencies...
call composer install --no-interaction
if errorlevel 1 goto :err_composer_install

:check_env
if exist .env goto :check_jwt
copy .env.example .env >nul
if errorlevel 1 goto :err_copy_env
php artisan key:generate
if errorlevel 1 goto :err_app_key

:check_jwt
echo Validating JWT_SECRET configuration...
php -r "require 'vendor/autoload.php'; $app = require 'bootstrap/app.php'; $app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap(); App\Support\Jwt::secret();"
if errorlevel 1 goto :err_jwt

netstat -ano | findstr /R /C:":8000 .*LISTENING" >nul 2>nul
if not errorlevel 1 goto :err_port8000

netstat -ano | findstr /R /C:":8001 .*LISTENING" >nul 2>nul
if not errorlevel 1 goto :err_port8001

netstat -ano | findstr /R /C:":8002 .*LISTENING" >nul 2>nul
if not errorlevel 1 goto :err_port8002

echo Checking database schema (backup is taken before any migration)...
php artisan khohang:upgrade
if errorlevel 1 goto :err_upgrade

echo Starting realtime chat server (WebSocket ws://127.0.0.1:8001/ws/rt)...
start "KhoHang Realtime (WebSocket)" cmd /k php artisan rt:serve
echo [NOTE] When stopping the backend, close BOTH this window and the "KhoHang Realtime (WebSocket)" window.
echo.

echo Starting HTTP API at http://127.0.0.1:8000
echo.
php artisan serve --host=127.0.0.1 --port=8000
if errorlevel 1 goto :err_serve

pause
endlocal
exit /b 0

:err_dir
echo [ERROR] Failed to enter KhoHang_API\php directory.
pause
exit /b 1

:err_php
echo [ERROR] PHP 8.3+ is required: https://windows.php.net/download
pause
exit /b 1

:err_composer
echo [ERROR] Composer is required: https://getcomposer.org/download/
pause
exit /b 1

:err_composer_install
echo [ERROR] Composer install failed.
pause
exit /b 1

:err_copy_env
echo [ERROR] Could not copy .env.example to .env.
pause
exit /b 1

:err_app_key
echo [ERROR] Failed to generate Laravel APP_KEY.
pause
exit /b 1

:err_jwt
echo.
echo [ERROR] JWT_SECRET is missing, shorter than 32 chars, or uses an example value.
echo Set a strong JWT_SECRET in shared KhoHang_API\.env (recommended so PHP and FastAPI rollback share the same secret).
echo Example generator:
echo   php -r "echo bin2hex(random_bytes(32));"
pause
exit /b 1

:err_port8000
echo [ERROR] Port 8000 is already in use. Stop any existing PHP or FastAPI backend first.
pause
exit /b 1

:err_port8001
echo [ERROR] Port 8001 is already in use. Stop any existing Workerman realtime server first.
pause
exit /b 1

:err_port8002
echo [ERROR] Port 8002 is already in use. Stop any existing Workerman internal bridge ("KhoHang Realtime (WebSocket)") first.
pause
exit /b 1

:err_upgrade
echo [ERROR] Schema upgrade failed - database left untouched.
pause
exit /b 1

:err_serve
echo [ERROR] PHP HTTP server exited with an error.
pause
exit /b 1
