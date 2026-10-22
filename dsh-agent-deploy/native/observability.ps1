param([ValidateSet('Setup','Start','Stop','Status','Test')][string]$Action='Status')
$ErrorActionPreference='Stop'
$projectRoot=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$stateDir=Join-Path $projectRoot '.local\native\observability'
$programs=@{
    prometheus=@{Version='3.15.0';Archive='prometheus-3.15.0.windows-amd64.zip';Exe='prometheus-3.15.0.windows-amd64\prometheus.exe';Url='https://github.com/prometheus/prometheus/releases/download/v3.15.0/prometheus-3.15.0.windows-amd64.zip';Hash='5d333b385557d9adc2ff015d13da9809baccc52fb800a82d1e5c94b79258f87e';Port=9090}
    jaeger=@{Version='2.22.0';Archive='jaeger-2.22.0-windows-amd64.zip';Exe='jaeger-2.22.0-windows-amd64\jaeger.exe';Url='https://github.com/jaegertracing/jaeger/releases/download/v2.22.0/jaeger-2.22.0-windows-amd64.zip';Hash='0fe3343c49e44e3c1e86846767286a3d7d16c8f89fff6e285e7e5a8bd34442c8';Port=16686}
}
function Get-Executable([string]$Name){return Join-Path (Join-Path $projectRoot ".tools\$Name-$($programs[$Name].Version)") $programs[$Name].Exe}
function Get-Managed([string]$Name){
    $path=Join-Path $stateDir "$Name-process.json"
    if(!(Test-Path -LiteralPath $path)){return $null}
    $record=Get-Content -LiteralPath $path -Raw | ConvertFrom-Json
    $managed=Get-Process -Id $record.pid -ErrorAction SilentlyContinue
    if(!$managed){return $null}
    if($managed.Path -ne (Get-Executable $Name) -or $managed.StartTime.ToUniversalTime().Ticks.ToString() -ne $record.startTicks){throw "PID reused for $Name; refusing to operate on it."}
    return $managed
}
if($Action -eq 'Setup'){
    foreach($name in @('prometheus','jaeger')){
        $spec=$programs[$name];$destination=Join-Path $projectRoot ".tools\$name-$($spec.Version)"
        if(!(Test-Path -LiteralPath (Get-Executable $name))){
            New-Item -ItemType Directory -Path $destination -Force | Out-Null
            $archive=Join-Path $destination $spec.Archive
            if(!(Test-Path -LiteralPath $archive)){Invoke-WebRequest -UseBasicParsing -Uri $spec.Url -OutFile $archive}
            if((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant() -ne $spec.Hash){throw "Invalid $name archive hash; no extraction attempted."}
            Expand-Archive -LiteralPath $archive -DestinationPath $destination
        }
    }
    & node (Join-Path $PSScriptRoot 'observability.mjs') setup
    if($LASTEXITCODE -ne 0){throw 'Monitoring configuration failed'}
}
if($Action -in @('Setup','Start')){
    foreach($name in @('jaeger','prometheus')){
        if(Get-Managed $name){continue}
        $checkPorts=if($name -eq 'jaeger'){@(16686,4318,4317)}else{@(9090)}
        foreach($port in $checkPorts){if(Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue){throw "Port $port is already owned; no process stopped."}}
        $argsList=if($name -eq 'jaeger'){@('--config=jaeger.yaml')}else{@('--config.file=prometheus.yaml','--storage.tsdb.path=data','--storage.tsdb.retention.time=7d','--storage.tsdb.retention.size=512MB','--web.listen-address=127.0.0.1:9090')}
        $stamp=Get-Date -Format 'yyyyMMdd-HHmmss'
        $previousEndpoint=$env:OTEL_EXPORTER_OTLP_TRACES_ENDPOINT
        $previousSampler=$env:OTEL_TRACES_SAMPLER
        try{
            # Jaeger 2.22 explicitly constructs a gRPC exporter (ignores TRACES_EXPORTER=none).
            # Bind that transport to loopback and avoid sampling Jaeger's own query traces.
            if($name -eq 'jaeger'){$env:OTEL_EXPORTER_OTLP_TRACES_ENDPOINT='http://127.0.0.1:4317';$env:OTEL_TRACES_SAMPLER='always_off'}
            $managed=Start-Process -FilePath (Get-Executable $name) -ArgumentList $argsList -WorkingDirectory $stateDir -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $stateDir "$name-$stamp.stdout.log") -RedirectStandardError (Join-Path $stateDir "$name-$stamp.stderr.log")
        }finally{$env:OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=$previousEndpoint;$env:OTEL_TRACES_SAMPLER=$previousSampler}
        @{pid=$managed.Id;startTicks=$managed.StartTime.ToUniversalTime().Ticks.ToString()} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $stateDir "$name-process.json") -Encoding UTF8
    }
    Start-Sleep -Seconds 1
}
if($Action -eq 'Stop'){
    foreach($name in @('prometheus','jaeger')){$managed=Get-Managed $name;if($managed){Stop-Process -Id $managed.Id}}
    Write-Host 'Monitoring stopped. Jaeger local in-memory traces are lost; request logs and Prometheus data are retained.'
}
if($Action -in @('Setup','Start','Test','Status')){
    foreach($name in @('prometheus','jaeger')){
        $managed=Get-Managed $name;$ready=$false
        $attempts=if($Action -in @('Setup','Start')){10}else{1}
        for($attempt=0;$attempt -lt $attempts -and !$ready;$attempt++){
            try{$path=if($name -eq 'prometheus'){'/-/ready'}else{'/api/v3/services'};$response=Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$($programs[$name].Port)$path" -TimeoutSec 2;$ready=$response.StatusCode -eq 200}catch{}
            if(!$ready -and $attempt -lt $attempts-1){Start-Sleep -Milliseconds 300}
        }
        [PSCustomObject]@{Service=$name;Running=[bool]$managed;Ready=$ready;Port=$programs[$name].Port} | Format-Table
        if($Action -ne 'Status' -and !$ready){throw "$name is not ready; inspect .local/native/observability logs."}
    }
}
