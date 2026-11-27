param(
    [string]$DraftDir = (Join-Path $PSScriptRoot "../.qa/fidelity-drafts"),
    [string]$FixtureDir = (Join-Path $PSScriptRoot "../tests/fixtures"),
    [string]$ReferenceDir = (Join-Path $PSScriptRoot "../.qa/fidelity-word-reference"),
    [string]$PdfInfo = "pdfinfo"
)

$ErrorActionPreference = "Stop"
$DraftDir = [IO.Path]::GetFullPath($DraftDir)
$FixtureDir = [IO.Path]::GetFullPath($FixtureDir)
$ReferenceDir = [IO.Path]::GetFullPath($ReferenceDir)
$cases = Get-Content -Raw -LiteralPath (Join-Path $DraftDir "candidates.json") | ConvertFrom-Json
if ($cases.Count -lt 8 -or $cases.Count -gt 10) { throw "Expected 8 to 10 fixture candidates" }
[void][IO.Directory]::CreateDirectory($FixtureDir)
[void][IO.Directory]::CreateDirectory($ReferenceDir)
$word = $null
$document = $null
$results = @()
try {
    $word = New-Object -ComObject Word.Application
    $word.Visible = $false
    $word.DisplayAlerts = 0
    $word.AutomationSecurity = 3
    $word.Options.Pagination = $true
    $version = [string]$word.Version
    $build = [string]$word.Build
    foreach ($case in $cases) {
        if ([IO.Path]::GetFileName($case.file) -ne $case.file -or -not $case.file.EndsWith(".docx")) {
            throw "Invalid fixture filename"
        }
        $source = Join-Path $DraftDir $case.file
        $target = Join-Path $FixtureDir $case.file
        $reference = Join-Path $ReferenceDir ([IO.Path]::GetFileNameWithoutExtension($case.file) + ".pdf")
        if (Test-Path -LiteralPath $target) { throw "Refusing to overwrite existing baseline: $target" }
        try {
            $document = $word.Documents.Open($source, $false, $true, $false)
            $document.Repaginate()
            $pages = [int]$document.ComputeStatistics(2)
            $document.SaveAs2($target, 16)
            $document.ExportAsFixedFormat($reference, 17)
        } finally {
            if ($null -ne $document) {
                $document.Close(0)
                [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($document)
                $document = $null
            }
        }
        $info = & $PdfInfo $reference
        if ($LASTEXITCODE -ne 0) { throw "Cannot inspect Word reference PDF" }
        $match = [regex]::Match(($info -join "`n"), '(?m)^Pages:\s+(\d+)\s*$')
        if (-not $match.Success -or [int]$match.Groups[1].Value -ne $pages) {
            throw "Word statistics and reference PDF disagree for $($case.file)"
        }
        $results += [ordered]@{
            file = $case.file
            coverage = @($case.coverage)
            pages = $pages
            sha256 = (Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash.ToLowerInvariant()
            referencePdfSha256 = (Get-FileHash -LiteralPath $reference -Algorithm SHA256).Hash.ToLowerInvariant()
        }
        Write-Output "$($case.file): Word=$pages, reference PDF=$pages"
    }
} finally {
    if ($null -ne $word) {
        $word.Quit(0)
        [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($word)
    }
}
$manifest = [ordered]@{
    schemaVersion = 1
    baseline = [ordered]@{
        application = "Microsoft Word"
        version = $version
        build = $build
        recordedAt = [DateTimeOffset]::Now.ToString("o")
        method = "Repaginate + ComputeStatistics(2) + SaveAs2(16) + ExportAsFixedFormat(17); PDF pages checked with pdfinfo"
    }
    fixtures = $results
}
$json = ConvertTo-Json -Depth 8 -InputObject $manifest
[IO.File]::WriteAllText((Join-Path $FixtureDir "manifest.json"), $json + "`n", [Text.UTF8Encoding]::new($false))
