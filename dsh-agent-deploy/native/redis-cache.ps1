param([ValidateSet('Setup','Start','Stop','Status','Test')][string]$Action='Status')
$ErrorActionPreference='Stop'
$projectRoot=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$stateDir=Join-Path $projectRoot '.local\native'
$installDir=Join-Path $projectRoot '.tools\redis-8.10.2'
$redisExe=Join-Path $installDir 'Redis-8.10.2-Windows-x64-msys2\redis-server.exe'
$recordPath=Join-Path $stateDir 'redis-cache-process.json'
$helper=Join-Path $PSScriptRoot 'redis-cache.mjs'
function Invoke-RedisHelper([string]$Command) {
    & node $helper $Command
    if($LASTEXITCODE -ne 0) {throw 'Redis helper failed; credentials and files retained.'}
}
function Get-RedisProcess {
    if(!(Test-Path -LiteralPath $recordPath)) {return $null}
    $record=Get-Content -LiteralPath $recordPath -Raw | ConvertFrom-Json
    $managed=Get-Process -Id $record.pid -ErrorAction SilentlyContinue
    if(!$managed) {return $null}
    if($managed.Path -ne $redisExe -or $managed.StartTime.ToUniversalTime().Ticks.ToString() -ne $record.startTicks) {throw 'Redis PID was reused; refusing to operate on it.'}
    return $managed
}
if($Action -eq 'Setup') {
    if(!(Test-Path -LiteralPath $redisExe)) {
        New-Item -ItemType Directory -Path $installDir -Force | Out-Null
        $archive=Join-Path $installDir 'Redis-8.10.2-Windows-x64-msys2.zip'
        if(!(Test-Path -LiteralPath $archive)) {Invoke-WebRequest -UseBasicParsing -Uri 'https://github.com/redis-windows/redis-windows/releases/download/8.10.2/Redis-8.10.2-Windows-x64-msys2.zip' -OutFile $archive}
        if((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant() -ne '7c8cebd50347eaa1d9e784da842ed47a4f33394637835531d6614777b950ee85') {throw 'Redis archive checksum mismatch; no extraction attempted.'}
        Expand-Archive -LiteralPath $archive -DestinationPath $installDir
    }
    Invoke-RedisHelper 'setup'
}
if($Action -in @('Setup','Start')) {
    if(!(Test-Path -LiteralPath (Join-Path $stateDir 'redis-cache.conf'))) {throw 'Run Setup first.'}
    if(!(Get-RedisProcess)) {
        if(Get-NetTCPConnection -State Listen -LocalPort 6379 -ErrorAction SilentlyContinue) {throw 'Port 6379 is owned by another process; nothing was stopped.'}
        New-Item -ItemType Directory -Path (Join-Path $stateDir 'logs') -Force | Out-Null
        # MSYS uses POSIX path parsing; resolve the fixed config filename against cwd.
        $managed=Start-Process -FilePath $redisExe -ArgumentList @('redis-cache.conf') -WorkingDirectory $stateDir -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $stateDir 'logs\redis-cache.stdout.log') -RedirectStandardError (Join-Path $stateDir 'logs\redis-cache.stderr.log')
        @{pid=$managed.Id;startTicks=$managed.StartTime.ToUniversalTime().Ticks.ToString()} | ConvertTo-Json | Set-Content -LiteralPath $recordPath -Encoding UTF8
        Start-Sleep -Milliseconds 500
    }
    Invoke-RedisHelper 'health'
}
if($Action -eq 'Stop') {
    $managed=Get-RedisProcess
    if($managed) {Stop-Process -Id $managed.Id; Write-Host 'Stopped project Redis. Only disposable cache memory is lost; PostgreSQL and private configuration are retained.'}
}
if($Action -eq 'Status') {
    $managed=Get-RedisProcess
    [PSCustomObject]@{Service='redis-cache';Port=6379;Running=[bool]$managed;PID=$(if($managed){$managed.Id}else{$null})} | Format-Table
}
if($Action -eq 'Test') {Invoke-RedisHelper 'health'}
