@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not exist build mkdir build

where gcc >nul 2>nul
if %errorlevel%==0 (
    echo [MinGW GCC] 正在编译 build\eeg_alg.dll ...
    gcc -std=c99 -O3 -shared -Wall -Wextra -Werror -Iinclude ^
        src\eeg_dsp.c src\eeg_sqd.c src\eeg_pipeline.c ^
        src\eeg_coherence.c src\eeg_sleep.c src\eeg_protocol.c src\eeg_report.c ^
        -lm -o build\eeg_alg.dll
    if %errorlevel%==0 (
        echo [成功] 已生成 c_core\build\eeg_alg.dll
        exit /b 0
    )
)

where cl >nul 2>nul
if %errorlevel%==0 (
    echo [MSVC cl] 正在编译 build\eeg_alg.dll ...
    cl /nologo /O2 /LD /Iinclude ^
        src\eeg_dsp.c src\eeg_sqd.c src\eeg_pipeline.c ^
        src\eeg_coherence.c src\eeg_sleep.c src\eeg_protocol.c src\eeg_report.c ^
        /Fe:build\eeg_alg.dll
    if %errorlevel%==0 (
        echo [成功] 已生成 c_core\build\eeg_alg.dll
        exit /b 0
    )
)

echo [提示] 未检测到 gcc 或 MSVC cl，可直接使用 Python/SciPy 回退引擎运行 start_win.bat。
exit /b 1
