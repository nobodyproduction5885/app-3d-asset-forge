[CmdletBinding()]
param(
    [string]$RepoPath = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path,
    [string]$ExpectedBranch,
    [string]$ExpectedHead,
    [string]$AllowedCargoSha256,
    [string]$PythonPath = $env:FORGE_PYTHON,
    [switch]$CoreOnly
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false

$StageOrder = @(
    'preflight',
    'environment',
    'repository-check',
    'tauri-build',
    'driver',
    'desktop-acceptance',
    'photoshoot-checkpoints',
    'final-identity'
)

$RunStamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddHHmmss')
$RunSuffix = [guid]::NewGuid().ToString('N').Substring(0, 12)
$RunId = "asset-forge-full-$RunStamp-$RunSuffix"
$ArtifactsRoot = Join-Path $RepoPath 'artifacts\full-qualification'
$EvidenceDir = Join-Path $ArtifactsRoot $RunId
$ReportPath = Join-Path $EvidenceDir 'summary.json'
$SummaryPath = Join-Path $EvidenceDir 'summary.txt'
$CargoPath = Join-Path $RepoPath 'src-tauri\Cargo.toml'
$AppPath = Join-Path $RepoPath 'src-tauri\target\debug\app-3d-asset-forge.exe'

New-Item -ItemType Directory -Force -Path $EvidenceDir | Out-Null
Set-Location -LiteralPath $RepoPath

$Stages = [ordered]@{}
foreach ($Name in $StageOrder) {
    $Stages[$Name] = [ordered]@{
        name = $Name
        status = 'skipped'
        startedAt = $null
        finishedAt = $null
        durationMs = $null
        detail = 'Not reached.'
        output = $null
    }
}

$StartedAt = [DateTimeOffset]::UtcNow
$PrimaryFailure = $null
$SourceBranch = $null
$SourceHead = $null
$InitialStatus = @()
$InitialCargoSha = $null
$AppSha = $null
$DesktopResultPath = $null
$DesktopRunId = $null

$OriginalForgePython = $env:FORGE_PYTHON
$OriginalExpectedBranch = $env:ASSET_FORGE_EXPECTED_BRANCH
$OriginalExpectedHead = $env:ASSET_FORGE_EXPECTED_HEAD
$OriginalExpectedApp = $env:ASSET_FORGE_EXPECTED_APP_SHA256
$OriginalExpectedCargo = $env:ASSET_FORGE_EXPECTED_CARGO_SHA256
$OriginalRunId = $env:ASSET_FORGE_ACCEPTANCE_RUN_ID
$OriginalPhotoshootOrigin = $env:ASSET_FORGE_PHOTOSHOOT_ORIGIN
$OriginalPhotoshootSessionId = $env:ASSET_FORGE_PHOTOSHOOT_SESSION_ID
$OriginalPhotoshootToken = $env:ASSET_FORGE_PHOTOSHOOT_TOKEN
$OriginalPhotoshootInstanceId = $env:ASSET_FORGE_PHOTOSHOOT_INSTANCE_ID

function Invoke-CheckedNative {
    param(
        [Parameter(Mandatory)][string]$File,
        [Parameter(Mandatory)][string[]]$Arguments
    )
    & $File @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "$File $($Arguments -join ' ') failed with exit $LASTEXITCODE."
    }
}

function Invoke-QualificationStage {
    param(
        [Parameter(Mandatory)][string]$Name,
        [Parameter(Mandatory)][scriptblock]$Action
    )

    $Stage = $Stages[$Name]
    $Stage.status = 'running'
    $Stage.detail = $null
    $Started = [DateTimeOffset]::UtcNow
    $Stage.startedAt = $Started.ToString('o')
    $LogPath = Join-Path $EvidenceDir "$Name.log"

    try {
        $Output = & $Action *>&1 | Tee-Object -FilePath $LogPath
        $Stage.status = 'passed'
        $Stage.output = [ordered]@{ log = $LogPath }
        if ($Output) {
            $Stage.output.lines = @($Output).Count
        }
    }
    catch {
        $Stage.status = 'failed'
        $Stage.detail = $_.Exception.Message
        $Stage.output = [ordered]@{ log = $LogPath }
        throw
    }
    finally {
        $Finished = [DateTimeOffset]::UtcNow
        $Stage.finishedAt = $Finished.ToString('o')
        $Stage.durationMs = [math]::Round(($Finished - $Started).TotalMilliseconds)
    }
}

function Set-WaitingStage {
    param([string]$Name, [string]$Detail)
    $Now = [DateTimeOffset]::UtcNow
    $Stages[$Name] = [ordered]@{
        name = $Name
        status = 'waiting'
        startedAt = $Now.ToString('o')
        finishedAt = $Now.ToString('o')
        durationMs = 0
        detail = $Detail
        output = $null
    }
}

function Set-SkippedStage {
    param([string]$Name, [string]$Detail)
    $Now = [DateTimeOffset]::UtcNow
    $Stages[$Name] = [ordered]@{
        name = $Name
        status = 'skipped'
        startedAt = $Now.ToString('o')
        finishedAt = $Now.ToString('o')
        durationMs = 0
        detail = $Detail
        output = $null
    }
}

try {
    try {
        Invoke-QualificationStage -Name 'preflight' -Action {
            if (-not (Test-Path -LiteralPath $CargoPath)) {
                throw "Cargo.toml is missing: $CargoPath"
            }

            $script:SourceBranch = (git branch --show-current).Trim()
            if ($LASTEXITCODE -ne 0 -or -not $SourceBranch) {
                throw 'A named Git branch is required.'
            }

            $script:SourceHead = (git rev-parse HEAD).Trim()
            if ($LASTEXITCODE -ne 0 -or $SourceHead -notmatch '^[0-9a-f]{40}$') {
                throw 'Could not resolve exact Git HEAD.'
            }

            if ($ExpectedBranch -and $SourceBranch -ne $ExpectedBranch) {
                throw "Unexpected branch. Expected $ExpectedBranch, found $SourceBranch."
            }
            if ($ExpectedHead -and $SourceHead -ne $ExpectedHead) {
                throw "Unexpected HEAD. Expected $ExpectedHead, found $SourceHead."
            }

            $script:InitialStatus = @(git status --porcelain=v1)
            if ($LASTEXITCODE -ne 0) { throw 'git status failed.' }

            $script:InitialCargoSha = (Get-FileHash -LiteralPath $CargoPath -Algorithm SHA256).Hash.ToLowerInvariant()
            if ($AllowedCargoSha256) {
                if ($InitialCargoSha -ne $AllowedCargoSha256.ToLowerInvariant()) {
                    throw "Cargo.toml SHA differs from the explicitly allowed value: $InitialCargoSha"
                }
                if ($InitialStatus.Count -gt 1 -or ($InitialStatus.Count -eq 1 -and $InitialStatus[0] -ne ' M src-tauri/Cargo.toml')) {
                    throw "Dirty worktree exceeds the explicitly allowed Cargo.toml delta: $($InitialStatus -join '; ')"
                }
            }
            elseif ($InitialStatus.Count -ne 0) {
                throw "Worktree must be clean unless -AllowedCargoSha256 authorizes the single Cargo.toml delta: $($InitialStatus -join '; ')"
            }

            Write-Host "BRANCH=$SourceBranch"
            Write-Host "HEAD=$SourceHead"
            Write-Host "CARGO_SHA256=$InitialCargoSha"
            Write-Host "WORKTREE=$($InitialStatus -join '; ')"
        }

        Invoke-QualificationStage -Name 'environment' -Action {
            $NodeVersion = (& node --version).Trim()
            if ($LASTEXITCODE -ne 0) { throw 'node --version failed.' }
            if ($NodeVersion -notmatch '^v24\.') {
                throw "Asset Forge requires Node 24.x; received $NodeVersion."
            }

            $NpmVersion = (& npm --version).Trim()
            if ($LASTEXITCODE -ne 0) { throw 'npm --version failed.' }

            if (-not $PythonPath) {
                $PythonCommand = Get-Command python.exe -ErrorAction SilentlyContinue
                if ($PythonCommand) { $script:PythonPath = $PythonCommand.Source }
            }
            if (-not $PythonPath -or -not (Test-Path -LiteralPath $PythonPath)) {
                throw 'A Python runtime is required. Pass -PythonPath or set FORGE_PYTHON.'
            }

            $PythonVersion = (& $PythonPath --version 2>&1 | Out-String).Trim()
            if ($LASTEXITCODE -ne 0) { throw 'Python verification failed.' }
            $env:FORGE_PYTHON = $PythonPath

            Write-Host "NODE=$NodeVersion"
            Write-Host "NPM=$NpmVersion"
            Write-Host "PYTHON=$PythonVersion"
            Write-Host "FORGE_PYTHON=$PythonPath"
        }

        Invoke-QualificationStage -Name 'repository-check' -Action {
            Invoke-CheckedNative -File 'npm' -Arguments @('run', 'check')
        }

        Invoke-QualificationStage -Name 'tauri-build' -Action {
            Invoke-CheckedNative -File 'npm' -Arguments @('run', 'tauri', '--', 'build', '--debug', '--no-bundle')
            if (-not (Test-Path -LiteralPath $AppPath)) {
                throw "Debug executable was not produced: $AppPath"
            }
            $script:AppSha = (Get-FileHash -LiteralPath $AppPath -Algorithm SHA256).Hash.ToLowerInvariant()
            Write-Host "APP=$AppPath"
            Write-Host "APP_SHA256=$AppSha"
        }

        Invoke-QualificationStage -Name 'driver' -Action {
            Invoke-CheckedNative -File 'npm' -Arguments @('run', 'acceptance:desktop:driver')
        }

        Invoke-QualificationStage -Name 'desktop-acceptance' -Action {
            $script:DesktopRunId = "$RunId-desktop"
            $env:ASSET_FORGE_ACCEPTANCE_RUN_ID = $DesktopRunId
            $env:ASSET_FORGE_EXPECTED_BRANCH = $SourceBranch
            $env:ASSET_FORGE_EXPECTED_HEAD = $SourceHead
            $env:ASSET_FORGE_EXPECTED_APP_SHA256 = $AppSha
            $env:ASSET_FORGE_EXPECTED_CARGO_SHA256 = $InitialCargoSha

            # Core qualification and the as-yet-unwired full mode must not
            # inherit independent Photoshoot hooks from the caller's shell.
            # External captures remain opt-in only for the standalone desktop
            # harness until exact reviewed window/baseline proof is integrated.
            $env:ASSET_FORGE_PHOTOSHOOT_ORIGIN = $null
            $env:ASSET_FORGE_PHOTOSHOOT_SESSION_ID = $null
            $env:ASSET_FORGE_PHOTOSHOOT_TOKEN = $null
            $env:ASSET_FORGE_PHOTOSHOOT_INSTANCE_ID = $null

            & npm run acceptance:desktop
            $DesktopExit = $LASTEXITCODE

            $script:DesktopResultPath = Join-Path $RepoPath "artifacts\desktop-acceptance\$DesktopRunId\result.json"
            if (-not (Test-Path -LiteralPath $DesktopResultPath)) {
                throw "Desktop acceptance did not create result.json: $DesktopResultPath"
            }

            $DesktopResult = Get-Content -LiteralPath $DesktopResultPath -Raw | ConvertFrom-Json
            if ($DesktopExit -ne 0 -or $DesktopResult.ok -ne $true) {
                throw "Desktop acceptance failed. Exit=$DesktopExit; result=$DesktopResultPath"
            }

            Write-Host "DESKTOP_RUN_ID=$DesktopRunId"
            Write-Host "DESKTOP_RESULT=$DesktopResultPath"
            Write-Host 'DESKTOP_OK=True'
        }

        if ($CoreOnly) {
            Set-SkippedStage -Name 'photoshoot-checkpoints' -Detail 'Explicit -CoreOnly mode; Photoshoot checkpoint qualification was not claimed.'
        }
        else {
            Set-WaitingStage -Name 'photoshoot-checkpoints' -Detail 'Photoshoot checkpoint source is on its development main, but observed Asset Forge window identity, native Windows acceptance, reviewed baselines and six live checkpoints remain unqualified under dev-repo-photoshoot#44. Full mode intentionally remains unwired.'
        }
    }
    catch {
        $PrimaryFailure = $_.Exception.Message
        foreach ($Name in $StageOrder) {
            if ($Name -eq 'final-identity') { continue }
            if ($Stages[$Name].status -eq 'skipped' -and $Stages[$Name].detail -eq 'Not reached.') {
                Set-SkippedStage -Name $Name -Detail "Not run after earlier failure: $PrimaryFailure"
            }
        }
    }

    try {
        Invoke-QualificationStage -Name 'final-identity' -Action {
            $FinalBranch = (git branch --show-current).Trim()
            if ($LASTEXITCODE -ne 0 -or -not $FinalBranch) { throw 'Final git branch inspection failed.' }
            if ($SourceBranch -and $FinalBranch -ne $SourceBranch) {
                throw "Branch changed during qualification: $SourceBranch -> $FinalBranch"
            }

            $FinalHead = (git rev-parse HEAD).Trim()
            if ($LASTEXITCODE -ne 0) { throw 'Final git rev-parse failed.' }
            if ($SourceHead -and $FinalHead -ne $SourceHead) {
                throw "HEAD changed during qualification: $SourceHead -> $FinalHead"
            }

            $FinalCargoSha = (Get-FileHash -LiteralPath $CargoPath -Algorithm SHA256).Hash.ToLowerInvariant()
            if ($InitialCargoSha -and $FinalCargoSha -ne $InitialCargoSha) {
                throw "Cargo.toml changed during qualification: $InitialCargoSha -> $FinalCargoSha"
            }

            $FinalStatus = @(git status --porcelain=v1)
            if ($LASTEXITCODE -ne 0) { throw 'Final git status failed.' }
            if (($FinalStatus -join [Environment]::NewLine) -ne ($InitialStatus -join [Environment]::NewLine)) {
                throw "Tracked worktree changed during qualification. Before=[$($InitialStatus -join '; ')] After=[$($FinalStatus -join '; ')]"
            }

            if ($AppSha) {
                if (-not (Test-Path -LiteralPath $AppPath -PathType Leaf)) {
                    throw "Application executable missing during final qualification: $AppPath"
                }
                $FinalAppSha = (Get-FileHash -LiteralPath $AppPath -Algorithm SHA256).Hash.ToLowerInvariant()
                if ($FinalAppSha -ne $AppSha) {
                    throw "Application executable changed during qualification: $AppSha -> $FinalAppSha"
                }
            }

            Write-Host "FINAL_HEAD=$FinalHead"
            Write-Host "FINAL_CARGO_SHA256=$FinalCargoSha"
            Write-Host "FINAL_WORKTREE=$($FinalStatus -join '; ')"
        }
    }
    catch {
        if (-not $PrimaryFailure) { $PrimaryFailure = $_.Exception.Message }
    }
}
finally {
    $env:FORGE_PYTHON = $OriginalForgePython
    $env:ASSET_FORGE_EXPECTED_BRANCH = $OriginalExpectedBranch
    $env:ASSET_FORGE_EXPECTED_HEAD = $OriginalExpectedHead
    $env:ASSET_FORGE_EXPECTED_APP_SHA256 = $OriginalExpectedApp
    $env:ASSET_FORGE_EXPECTED_CARGO_SHA256 = $OriginalExpectedCargo
    $env:ASSET_FORGE_ACCEPTANCE_RUN_ID = $OriginalRunId
    $env:ASSET_FORGE_PHOTOSHOOT_ORIGIN = $OriginalPhotoshootOrigin
    $env:ASSET_FORGE_PHOTOSHOOT_SESSION_ID = $OriginalPhotoshootSessionId
    $env:ASSET_FORGE_PHOTOSHOOT_TOKEN = $OriginalPhotoshootToken
    $env:ASSET_FORGE_PHOTOSHOOT_INSTANCE_ID = $OriginalPhotoshootInstanceId
}

$FinishedAt = [DateTimeOffset]::UtcNow
$StageList = @($StageOrder | ForEach-Object { [pscustomobject]$Stages[$_] })

$FirstFailed = $StageList | Where-Object status -eq 'failed' | Select-Object -First 1
$FirstWaiting = $StageList | Where-Object status -eq 'waiting' | Select-Object -First 1

if ($FirstFailed) {
    $Result = 'failed'
    $ExitCode = 1
    $FirstBlockingStage = $FirstFailed.name
}
elseif ($FirstWaiting -and -not $CoreOnly) {
    $Result = 'waiting'
    $ExitCode = 6
    $FirstBlockingStage = $FirstWaiting.name
}
else {
    $Required = @($StageOrder | Where-Object { -not ($CoreOnly -and $_ -eq 'photoshoot-checkpoints') })
    $Incomplete = $Required | Where-Object { $Stages[$_].status -ne 'passed' } | Select-Object -First 1
    if ($Incomplete) {
        $Result = 'failed'
        $ExitCode = 1
        $FirstBlockingStage = $Incomplete
    }
    else {
        $Result = $CoreOnly ? 'core-passed' : 'passed'
        $ExitCode = 0
        $FirstBlockingStage = $null
    }
}

$Report = [ordered]@{
    schemaVersion = 1
    kind = 'asset-forge.full-qualification'
    runId = $RunId
    mode = $CoreOnly ? 'core-only' : 'full'
    startedAt = $StartedAt.ToString('o')
    finishedAt = $FinishedAt.ToString('o')
    result = $Result
    exitCode = $ExitCode
    firstBlockingStage = $FirstBlockingStage
    source = [ordered]@{
        repository = 'nobodyproduction5885/app-3d-asset-forge'
        branch = $SourceBranch
        head = $SourceHead
    }
    app = [ordered]@{
        path = $AppPath
        sha256 = $AppSha
        desktopRunId = $DesktopRunId
        desktopResult = $DesktopResultPath
    }
    cargo = [ordered]@{
        path = $CargoPath
        sha256 = $InitialCargoSha
        allowedLocalDelta = [bool]$AllowedCargoSha256
    }
    photoshoot = [ordered]@{
        status = $Stages['photoshoot-checkpoints'].status
        consumerIssue = 'Nobodyworld/dev-repo-photoshoot#44'
        detail = $Stages['photoshoot-checkpoints'].detail
    }
    primaryFailure = $PrimaryFailure
    stages = $StageList
}

$Report | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $ReportPath -Encoding utf8

$Summary = @(
    '================================================================',
    'ASSET FORGE — FULL AUTOMATED QUALIFICATION',
    '================================================================',
    "RUN_ID=$RunId",
    "MODE=$($Report.mode)",
    "SOURCE_HEAD=$SourceHead",
    "APP_SHA256=$AppSha",
    "CARGO_SHA256=$InitialCargoSha",
    ''
)
foreach ($Stage in $StageList) {
    $Dots = '.' * [math]::Max(1, 28 - $Stage.name.Length)
    $Summary += "$($Stage.name) $Dots $($Stage.status.ToUpperInvariant())"
}
$Summary += @(
    '',
    '================================================================',
    "RESULT=$($Result.ToUpperInvariant())",
    "EXIT_CODE=$ExitCode",
    "FIRST_BLOCKING_STAGE=$FirstBlockingStage",
    "REPORT_JSON=$ReportPath",
    "REPORT_TEXT=$SummaryPath",
    '================================================================'
)
$SummaryText = ($Summary -join [Environment]::NewLine) + [Environment]::NewLine
Set-Content -LiteralPath $SummaryPath -Value $SummaryText -Encoding utf8
Write-Host ''
Write-Host $SummaryText

exit $ExitCode
