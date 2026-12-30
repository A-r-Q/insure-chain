<#
.SYNOPSIS
  InsureChain One-Click Dev Launcher (WSL2 4-Org Fabric + Windows Backend :3000 + Vue 3 Frontend :5173)
.PARAMETER FreshChain
  Rebuild 4-org Fabric network from scratch, redeploy latest claims-cc (v2.6), reset local SQLite DB, and purge encrypted evidence files.
#>
param(
    [switch]$FreshChain
)

$ErrorActionPreference = "Stop"
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$WslScripts = "/mnt/c/Users/arq/Desktop/qukuailian/insure-chain/network/scripts"

Write-Host "[InsureChain] Project root: $ProjectRoot" -ForegroundColor Cyan

if ($FreshChain) {
    Write-Host "[InsureChain] Rebuilding 4-org Fabric network and deploying claims-cc v2.6..." -ForegroundColor Yellow
    wsl -d Ubuntu-22.04 -e bash -lc "cd $WslScripts && ./network.sh up && ./deployCC.sh -v 2.6 -s 1"
    if ($LASTEXITCODE -ne 0) { throw "Fabric network fresh startup failed" }
    Remove-Item "$ProjectRoot\backend\data\insurechain.db*" -Force -ErrorAction SilentlyContinue
    Remove-Item "$ProjectRoot\backend\data\evidence\*.enc" -Force -ErrorAction SilentlyContinue
    Remove-Item "$ProjectRoot\backend\data\evidence\*.bak" -Force -ErrorAction SilentlyContinue
} else {
    Write-Host "[InsureChain] Checking WSL 4-org Fabric containers..." -ForegroundColor Cyan
    wsl -d Ubuntu-22.04 -e bash -lc "docker ps --filter label=service=insurechain-fabric --format 'table {{.Names}}\t{{.Status}}'"
}

Write-Host "[InsureChain] Opening WSL2 keepalive terminal (do NOT close during demo, see K4)..." -ForegroundColor Green
Start-Process -FilePath "wsl.exe" -ArgumentList "-d", "Ubuntu-22.04"

Start-Sleep -Seconds 5

Write-Host "[InsureChain] Opening Backend (:3000) terminal..." -ForegroundColor Green
Start-Process -FilePath "powershell.exe" -WorkingDirectory "$ProjectRoot\backend" -ArgumentList "-NoExit", "-Command", "npm run dev"

Write-Host "[InsureChain] Opening Frontend (:5173) terminal..." -ForegroundColor Green
Start-Process -FilePath "powershell.exe" -WorkingDirectory "$ProjectRoot\frontend" -ArgumentList "-NoExit", "-Command", "npm run dev"

Write-Host ""
Write-Host "[InsureChain] All 3 layers launched! Wait ~5s then open: http://localhost:5173" -ForegroundColor Cyan
Write-Host "[InsureChain] Demo script: $ProjectRoot\scripts\demo_show.md" -ForegroundColor Cyan
