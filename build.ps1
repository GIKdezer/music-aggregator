# Локальная сборка Music Aggregator под Windows.
# Запуск: powershell -ExecutionPolicy Bypass -File .\build.ps1
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

foreach ($tool in @("node", "npm", "cargo")) {
    if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) {
        throw "Не найден '$tool'. Установите Node.js LTS, Rust (MSVC) и Microsoft C++ Build Tools, затем откройте новый терминал."
    }
}

npm ci
if ($LASTEXITCODE -ne 0) { throw "npm ci завершился с ошибкой" }

npx tauri build
if ($LASTEXITCODE -ne 0) { throw "tauri build завершился с ошибкой" }

New-Item -ItemType Directory -Force -Path release | Out-Null
Copy-Item "src-tauri\target\release\music-aggregator.exe" "release\" -Force
Get-ChildItem "src-tauri\target\release\bundle\nsis\*.exe" -ErrorAction SilentlyContinue | Copy-Item -Destination "release\" -Force

Write-Host ""
Write-Host "Готово. Файлы лежат в папке release\" -ForegroundColor Green
Get-ChildItem release | Format-Table Name, Length
