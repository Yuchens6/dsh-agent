param([string]$Python='python')
$ErrorActionPreference='Stop'
$projectRoot=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$runtime=Join-Path $projectRoot '.tools/ppt-workflow/venv'
$pythonExe=Join-Path $runtime 'Scripts/python.exe'
if(!(Test-Path -LiteralPath $pythonExe)){
    & $Python -m venv $runtime
    if($LASTEXITCODE -ne 0){throw 'Python virtual environment creation failed'}
}
& $pythonExe -m pip install -r (Join-Path $projectRoot 'PPT-Workflow/requirements.txt')
if($LASTEXITCODE -ne 0){throw 'PPT workflow Python dependency installation failed'}
$modules=Join-Path $projectRoot 'PPT-Workflow/dependencies/r28'
& npm ci --ignore-scripts --prefix $modules
if($LASTEXITCODE -ne 0){throw 'R28 Node dependency installation failed'}
& $pythonExe -c 'import PIL,lxml,numpy,docx,pptx,openpyxl,pdfplumber,pypdf; print("PPT workflow dependencies ready")'
if($LASTEXITCODE -ne 0){throw 'PPT workflow dependency check failed'}
Write-Host 'Build the platform, then run node dsh-agent-deploy/native/ppt-workflow.mjs --publish. Workflow rendering requires Microsoft PowerPoint on this host.'
