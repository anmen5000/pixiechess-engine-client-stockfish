@echo off
chcp 65001 >nul
setlocal

echo ==================================================
echo 🔍 SCANNING SYSTEM HARDWARE...
echo ==================================================

:: 1. Lấy TỔNG SỐ NHÂN VẬT LÝ (Physical Cores) của tất cả các CPU bằng PowerShell
:: Lệnh này sẽ tự động lấy 26 + 26 = 52 (đối với Dual Xeon)
for /f "delims=" %%a in ('powershell -command "(Get-CimInstance Win32_Processor | Measure-Object -Property NumberOfCores -Sum).Sum"') do set CORES=%%a

:: 2. Lấy tổng số RAM (GB) bằng PowerShell 
for /f "delims=" %%a in ('powershell -command "[math]::Round((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory / 1GB)"') do set RAM=%%a

echo 🖥️ System detected: [%CORES% PHYSICAL CORES] and [%RAM% GB RAM]
echo 🚀 Starting Multi-Instance Stockfish Server...
echo ==================================================

:: 3. Khởi chạy Node.js và truyền biến vào
node server.js %CORES% %RAM%

pause