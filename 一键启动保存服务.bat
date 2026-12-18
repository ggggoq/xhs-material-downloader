@echo off
chcp 65001 >nul
setlocal

set "DIR=%~dp0"
if "%DIR:~-1%"=="\" set "DIR=%DIR:~0,-1%"

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 当前电脑未检测到 Node.js！
  echo 请先安装 Node.js（推荐 LTS 版本）：https://nodejs.org/
  echo 安装完成后重新双击本文件即可。
  pause
  exit /b 1
)

echo 正在写入开机自启并启动本机保存服务...
set "STARTUP=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\xhs-local-saver.vbs"
(
  echo Set WshShell = CreateObject^("WScript.Shell"^)
  echo WshShell.Run "node ""%DIR%\local-saver.js""", 0, False
) > "%STARTUP%"

wscript.exe "%DIR%\start-saver.vbs"
timeout /t 2 /nobreak >nul

echo.
echo [完成] 本机保存服务已在后台启动，并已加入开机自启！
echo 默认保存目录：\\192.168.2.19\团队文件-商品-2026\小红书素材\博主参考图
echo.
echo 接下来请打开 Chrome 浏览器：
echo   1. 地址栏输入 chrome://extensions/ 回车
echo   2. 打开右上角【开发者模式】
echo   3. 点击【加载已解压的扩展程序】，选择本文件夹：%DIR%
echo.
pause
