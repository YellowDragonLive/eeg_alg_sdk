@echo off
chcp 936 >nul
setlocal EnableExtensions
title EEG Algorithm SDK - 一键启动 (默认 SN: 2992)
cd /d "%~dp0"

echo ============================================================
echo   EEG Algorithm SDK - Windows 一键启动器 (自动默认模式)
echo   默认设备 SN: 2992
echo ============================================================
echo.

set "ARGS=--sn 2992"
if not "%~1"=="" (
    set "ARGS=%*"
)

rem ---- 1/3 选择 Python：优先挑依赖已就绪的解释器，避开权限不足的共享安装 ----
set "PYEXE="
set "DEPS_OK="

rem 首选固定虚拟环境 F:\eeg_venv（依赖齐全，避开系统 Python 权限问题）
if exist "F:\eeg_venv\Scripts\python.exe" call :TRY_PY "F:\eeg_venv\Scripts\python.exe"
for /f "delims=" %%P in ('where python 2^>nul') do (
    if not defined DEPS_OK call :TRY_PY "%%P"
)
if not defined DEPS_OK (
    for /f "delims=" %%P in ('py -3 -c "import sys;print(sys.executable)" 2^>nul') do (
        if not defined DEPS_OK call :TRY_PY "%%P"
    )
)
rem WorkBuddy 内置 Python（本机已装好依赖，优先于系统 Python）
for /d %%D in ("%USERPROFILE%\.workbuddy\binaries\python\versions\*") do (
    if exist "%%D\python.exe" if not defined DEPS_OK call :TRY_PY "%%D\python.exe"
)
if not defined DEPS_OK call :TRY_PY "%LOCALAPPDATA%\Programs\Python\Python313\python.exe"
if not defined DEPS_OK call :TRY_PY "%LOCALAPPDATA%\Programs\Python\Python312\python.exe"
if not defined DEPS_OK call :TRY_PY "%LOCALAPPDATA%\Programs\Python\Python311\python.exe"
if not defined DEPS_OK call :TRY_PY "%LOCALAPPDATA%\Programs\Python\Python310\python.exe"
if not defined DEPS_OK call :TRY_PY "C:\Python313\python.exe"
if not defined DEPS_OK call :TRY_PY "C:\Python312\python.exe"
if not defined DEPS_OK call :TRY_PY "C:\Python311\python.exe"

if not defined PYEXE (
    echo [错误] 没有找到 Python。
    echo   请安装 Python 3.10 及以上版本，安装时勾选 "Add Python to PATH"，然后重新双击本文件。
    goto :FAIL
)
echo [1/3] Python: %PYEXE%
"%PYEXE%" --version

rem ---- 2/3 依赖检查：缺失时装到当前用户目录，避开系统目录权限问题 ----
if defined DEPS_OK (
    echo [2/3] 依赖已就绪，跳过安装。
) else (
    echo [2/3] 正在安装依赖 bleak / websockets / numpy / scipy ...
    "%PYEXE%" -m pip install -r requirements.txt
    if not errorlevel 1 (
        echo [2/3] 依赖安装完成。
    ) else (
        echo [错误] 依赖安装失败。请手动执行：
        echo        "%PYEXE%" -m pip install -r requirements.txt
        echo   若仍失败，请把报错发给开发者。
        goto :FAIL
    )
)

rem ---- 检查旧服务：如端口已占用，自动停止旧 Python 服务后重启，无需人工输入 ----
netstat -ano | findstr ":8080" | findstr "LISTENING" >nul
if not errorlevel 1 (
    echo [提示] 检测到旧服务正在运行，正在自动重启以加载最新代码 ...
    for /f "tokens=5" %%P in ('netstat -ano ^| findstr ":8080" ^| findstr "LISTENING"') do call :KILL_PY "%%P"
    for /f "tokens=5" %%P in ('netstat -ano ^| findstr ":9090" ^| findstr "LISTENING"') do call :KILL_PY "%%P"
    ping -n 2 127.0.0.1 >nul
)

echo.
echo [3/3] 正在启动服务并自动打开浏览器 (参数: %ARGS%) ...
echo       网页地址: http://127.0.0.1:8080/eeg.html
echo       停止服务: 在本窗口按 Ctrl+C，或直接关闭窗口
echo.
"%PYEXE%" server\eeg_ble_server.py %ARGS%
echo.
echo 服务已退出。
endlocal
exit /b 0

:FAIL
echo.
echo 启动失败，请把上面的提示发给开发者。
pause
endlocal
exit /b 1

rem ---- 子程序：检验一个 Python 候选，依赖齐全则立即选中 ----
:TRY_PY
set "CAND=%~1"
if not exist "%CAND%" goto :EOF
"%CAND%" -c "import bleak, websockets, numpy, scipy" >nul 2>nul
if not errorlevel 1 (
    set "PYEXE=%CAND%"
    set "DEPS_OK=1"
    goto :EOF
)
if not defined PYEXE set "PYEXE=%CAND%"
goto :EOF

rem ---- 子程序：只停止 Python 进程，避免误杀其它程序 ----
:KILL_PY
set "OLDPID=%~1"
if not defined OLDPID goto :EOF
tasklist /FI "PID eq %OLDPID%" | findstr /I "python.exe" >nul
if errorlevel 1 goto :EOF
taskkill /PID %OLDPID% /F >nul 2>nul
goto :EOF
