param(
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$Arguments
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$candidates = @($env:PPT_LAYOUT_PYTHON, $env:CODEX_PRIMARY_RUNTIME_PYTHON)
if ($env:CODEX_PRIMARY_RUNTIME_ROOT) {
    $candidates += (Join-Path $env:CODEX_PRIMARY_RUNTIME_ROOT 'python/python.exe')
}
$poppler = Get-Command pdftoppm -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if ($poppler) {
    $parent = [System.IO.FileInfo]::new($poppler.Source).Directory
    while ($parent) {
        $bundled = Join-Path $parent.FullName 'python/python.exe'
        if ((Test-Path -LiteralPath $bundled -PathType Leaf) -and (Test-Path -LiteralPath (Join-Path $parent.FullName 'node/node_modules'))) {
            $candidates += $bundled
            break
        }
        $parent = $parent.Parent
    }
}
$system = Get-Command python -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if ($system) { $candidates += $system.Source }
$available = @($candidates | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Leaf) } | Select-Object -Unique)
if ($available.Count -eq 0) { throw 'Python 3.10+ is required.' }
$python = $null
foreach ($candidate in $available) {
    & $candidate -B -c 'import sys, PIL, pdfplumber, pptx; sys.exit(sys.version_info < (3, 10))' 2>$null
    if ($LASTEXITCODE -eq 0) { $python = $candidate; break }
}
if (!$python) { $python = $available[0] }
& $python -B (Join-Path $PSScriptRoot 'analyze.py') @Arguments
exit $LASTEXITCODE
