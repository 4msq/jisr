@echo off
chcp 65001 >nul
cd /d "%~dp0"
title جسر — التشغيل الكامل (Cloudflare HTTPS)
node scripts\start-jisr.mjs
if errorlevel 1 (
  echo.
  echo حدث خطأ أثناء التشغيل.
  pause
)
