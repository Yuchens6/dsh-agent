param(
    [ValidateSet('Install','Start','Stop','Status','Check','Configure','ConfigureLocal','ConfigureResend','ConfigureAliyun','Test')][string]$Action='Status',
    [ValidateSet('local','resend','aliyun')][string]$Provider
)
$ErrorActionPreference='Stop'
$projectRoot=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$stateDir=Join-Path $projectRoot '.local\native'
$toolDir=Join-Path $projectRoot '.tools\mail-login'
$keycloak=Join-Path $projectRoot '.tools\keycloak-26.7.4\keycloak-26.7.4'
$nodeExe=(Get-Command node).Source
function Helper([string]$Mode,[string]$SelectedProvider) {
    $helperArgs=@($Mode)
    if ($SelectedProvider) { $helperArgs += $SelectedProvider }
    & $nodeExe (Join-Path $PSScriptRoot 'email-login.mjs') @helperArgs
    if ($LASTEXITCODE -ne 0) { throw 'Email configuration failed. No credentials printed.' }
}
function Managed {
    $path=Join-Path $stateDir 'mailpit-process.json'
    if (!(Test-Path -LiteralPath $path)) { return $null }
    $record=Get-Content -LiteralPath $path -Raw | ConvertFrom-Json
    $managed=Get-Process -Id $record.pid -ErrorAction SilentlyContinue
    if (!$managed) { return $null }
    if ($managed.Path -ne $record.executable -or $managed.StartTime.ToUniversalTime().Ticks.ToString() -ne $record.startTicks) { throw 'Mailpit PID identity mismatch; refusing process operation.' }
    return $managed
}
if ($Action -eq 'Install') {
    New-Item -ItemType Directory -Path $toolDir -Force | Out-Null
    $releases=@(
        @{File='mailpit-windows-amd64.zip';Url='https://github.com/axllent/mailpit/releases/download/v1.31.5/mailpit-windows-amd64.zip';Hash='9637e21c02b33185fe69268ba05317152a5d8ac7877115e8a70e29b7e199e8dc'},
        @{File='email-otp-authenticator-v1.7.0-kc-26.7.3.jar';Url='https://github.com/for-keycloak/email-otp-authenticator/releases/download/v1.7.0/email-otp-authenticator-v1.7.0-kc-26.7.3.jar';Hash='54c0af569ba88aafef67a4c740e6c95cc02e8de3025e580c3b26129d3f5db64a'}
    )
    foreach ($release in $releases) {
        $path=Join-Path $toolDir $release.File
        if (!(Test-Path -LiteralPath $path)) { Invoke-WebRequest -Uri $release.Url -OutFile $path }
        if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant() -ne $release.Hash) { throw 'Downloaded artifact checksum mismatch; refusing install.' }
    }
    Expand-Archive -LiteralPath (Join-Path $toolDir 'mailpit-windows-amd64.zip') -DestinationPath (Join-Path $toolDir 'mailpit-1.31.5') -Force
    $config=Get-Content -LiteralPath (Join-Path $stateDir 'platform.json') -Raw | ConvertFrom-Json
    $classes=Join-Path $toolDir 'adapter-classes'
    New-Item -ItemType Directory -Path $classes -Force | Out-Null
    $jar=Join-Path $toolDir 'email-otp-authenticator-v1.7.0-kc-26.7.3.jar'
    & (Join-Path $config.javaHome 'bin\javac.exe') --release 21 -cp "$keycloak\lib\lib\main\*;$jar" -d $classes (Join-Path $projectRoot 'dsh-agent-iam\email-login\src\io\dsh\iam\VerifiedEmailOtpFactory.java')
    if ($LASTEXITCODE -ne 0) { throw 'Email policy adapter compilation failed' }
    & (Join-Path $config.javaHome 'bin\jar.exe') --create --file (Join-Path $toolDir 'dsh-email-policy.jar') -C $classes . -C (Join-Path $projectRoot 'dsh-agent-iam\email-login\resources') .
    if ($LASTEXITCODE -ne 0) { throw 'Email policy adapter packaging failed' }
    Copy-Item -LiteralPath $jar -Destination (Join-Path $keycloak 'providers\email-otp-authenticator-v1.7.0-kc-26.7.3.jar')
    Copy-Item -LiteralPath (Join-Path $toolDir 'dsh-email-policy.jar') -Destination (Join-Path $keycloak 'providers\dsh-email-policy.jar')
    Helper 'prepare'
    Write-Host 'Installed pinned Mailpit and email OTP provider. Restart IAM explicitly before ConfigureLocal.'
}
if ($Action -eq 'Start') {
    Helper 'prepare'
    if (!(Managed)) {
        foreach ($port in @(1025,8025)) { if (Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue) { throw "Port $port occupied; refusing to replace another process" } }
        $helper=Join-Path $PSScriptRoot 'platform.mjs'
        $managed=Start-Process -FilePath $nodeExe -ArgumentList @("`"$helper`"",'serve','mailpit') -WorkingDirectory $projectRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $stateDir 'logs\mailpit.stdout.log') -RedirectStandardError (Join-Path $stateDir 'logs\mailpit.stderr.log')
        @{pid=$managed.Id;executable=$nodeExe;startTicks=$managed.StartTime.ToUniversalTime().Ticks.ToString()} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $stateDir 'mailpit-process.json') -Encoding UTF8
    }
    $ready=$false
    for ($attempt=0;$attempt -lt 30;$attempt++) {
        try { $null=Invoke-WebRequest http://127.0.0.1:8025/readyz -TimeoutSec 1; $ready=$true; break } catch { Start-Sleep -Milliseconds 250 }
    }
    if (!$ready) { throw 'Mailpit not ready; inspect private logs' }
    $bindings=Get-NetTCPConnection -State Listen -LocalPort 1025,8025
    if (@($bindings | Where-Object LocalAddress -ne '127.0.0.1').Count) { throw 'Mailpit has unexpected non-loopback bindings' }
    Write-Host 'Mailpit ready: http://localhost:8025 (Basic Auth). SMTP 127.0.0.1:1025. No external relay.'
}
if ($Action -eq 'Stop') {
    $managed=Managed
    if ($managed) { & taskkill.exe /PID $managed.Id /T /F | Out-Null; if ($LASTEXITCODE -ne 0) { throw 'Mailpit stop failed' } }
    Write-Host 'Mailpit stopped. Captured test messages retained in private local database.'
}
if ($Action -eq 'Status') { if (Managed) { Write-Host 'Mailpit running; localhost:8025' } else { Write-Host 'Mailpit stopped' } }
if ($Action -eq 'ConfigureLocal') { Helper 'local' }
if ($Action -eq 'ConfigureResend') { Helper 'resend' }
if ($Action -eq 'ConfigureAliyun') { Helper 'aliyun' }
if ($Action -eq 'Check') { Helper 'check' $Provider }
if ($Action -eq 'Configure') { Helper 'configure' $Provider }
if ($Action -eq 'Test') {
    & $nodeExe (Join-Path $PSScriptRoot 'email-login-test.mjs')
    if ($LASTEXITCODE -ne 0) { throw 'Email login acceptance failed' }
}
