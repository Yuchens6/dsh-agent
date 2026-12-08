param(
    [string]$Source,
    [string]$Destination,
    [int]$Pixels = 2400,
    [switch]$Probe
)

$ErrorActionPreference = 'Stop'
$application = $null
$deck = $null

try {
    $application = New-Object -ComObject PowerPoint.Application
    if ($Probe) {
        Write-Output $application.Version
        return
    }

    # Force-disable macros before opening reference material. Never save to the source.
    $previousSecurity = $application.AutomationSecurity
    $application.AutomationSecurity = 3
    try {
        $deck = $application.Presentations.Open($Source, -1, 0, 0)
        if ([System.IO.Path]::GetExtension($Source) -ieq '.ppt') {
            $deck.SaveCopyAs((Join-Path $Destination 'normalized.pptx'), 24)
        }
        $size = $deck.PageSetup
        $scale = $Pixels / [Math]::Max($size.SlideWidth, $size.SlideHeight)
        $width = [Math]::Round($scale * $size.SlideWidth)
        $height = [Math]::Round($scale * $size.SlideHeight)
        $errors = @()
        for ($i = 1; $i -le $deck.Slides.Count; $i++) {
            $slide = $null
            try {
                $slide = $deck.Slides.Item($i)
                $slide.Export((Join-Path $Destination "page-$i.png"), 'PNG', $width, $height)
            } catch {
                $errors += @{ page = $i; message = $_.Exception.Message }
            } finally {
                if ($null -ne $slide) {
                    [void][Runtime.InteropServices.Marshal]::ReleaseComObject($slide)
                }
            }
        }
        $result = @{ count = $deck.Slides.Count; errors = $errors } | ConvertTo-Json -Compress
        [System.IO.File]::WriteAllText((Join-Path $Destination 'render.json'), $result)
    } finally {
        $application.AutomationSecurity = $previousSecurity
    }
} finally {
    if ($null -ne $deck) {
        $deck.Close()
        [void][Runtime.InteropServices.Marshal]::ReleaseComObject($deck)
    }
    if ($null -ne $application) {
        [void][Runtime.InteropServices.Marshal]::ReleaseComObject($application)
    }
}
