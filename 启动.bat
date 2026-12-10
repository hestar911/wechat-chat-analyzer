@echo off
cd /d "%~dp0"
title 恋爱分析桌面版

echo.
echo   ============================================
echo      恋爱分析桌面版  ·  纯本地运行
echo   ============================================
echo.

where node >nul 2>nul
if errorlevel 1 (
    echo   [错误] 未检测到 Node.js，请先安装 Node.js 18 或更高版本。
    echo   下载地址： https://nodejs.org/
    echo.
    pause
    exit /b 1
)

echo   正在启动，浏览器将自动打开...
echo   关闭本窗口即可退出程序。
echo.

node server.js

echo.
echo   程序已退出。
pause
