param(
    [Alias('n')]
    [switch]$DryRun,

    [Alias('h')]
    [switch]$Help,

    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$ExtraArgs = @()
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Show-Usage {
    @'
Usage: migrate-symlink-mode.ps1 [options]

Migrate an already-initialized Windows machine to chezmoi native symlink mode:
  1. Add or update `mode = "symlink"` in chezmoi.toml (preserving local [data]).
  2. Sync chezmoi configState template SHA-256 to clear template-drift warnings.
  3. Run `sudo chezmoi apply --mode=symlink -v` (or `--dry-run` without sudo).
  4. Remove obsolete file copies under ~/mydotfiles/ (keeping non-empty dirs).

Options:
  -n, -DryRun, --dry-run  Preview all actions without modifying config, state, or files
  -h, -Help, --help       Show this help message and exit
'@ | Write-Output
}

function Invoke-ChezmoiCapture {
    param(
        [Parameter(Mandatory = $true)]
        [string[]]$Arguments
    )

    $prevPreference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $output = & chezmoi @Arguments 2>$null
        $exitCode = $LASTEXITCODE
    }
    finally {
        $ErrorActionPreference = $prevPreference
    }

    if ($exitCode -ne 0) {
        throw "chezmoi $($Arguments -join ' ') failed with exit code $exitCode"
    }

    return (($output | Out-String).Trim())
}

function Update-ChezmoiConfig {
    param(
        [Parameter(Mandatory = $true)]
        [string]$ConfigFile,

        [Parameter(Mandatory = $true)]
        [bool]$IsDryRun
    )

    if (-not (Test-Path -LiteralPath $ConfigFile -PathType Leaf)) {
        Write-Error "chezmoi config file not found: $ConfigFile`nThis migration script is for already-initialized machines; run `chezmoi init` or `task init` on fresh machines."
        exit 1
    }

    $rawContent = [System.IO.File]::ReadAllText($ConfigFile)
    $newline = if ($rawContent.Contains("`r`n")) { "`r`n" } else { "`n" }
    $hadTrailingNewline = $rawContent.EndsWith("`n")
    $lines = [System.IO.File]::ReadAllLines($ConfigFile)

    $inRoot = $true
    $action = 'prepend'
    $replaceIndex = -1

    for ($i = 0; $i -lt $lines.Length; $i++) {
        $line = $lines[$i]
        if ($inRoot -and $line -match '^\s*\[') {
            $inRoot = $false
        }
        if ($inRoot) {
            if ($line -match '^\s*mode\s*=\s*"symlink"\s*(#.*)?$') {
                Write-Output "[ok] mode = `"symlink`" is already configured in $ConfigFile"
                return
            }
            if ($line -match '^\s*mode\s*=') {
                $action = 'replace'
                $replaceIndex = $i
                break
            }
        }
    }

    if ($IsDryRun) {
        if ($action -eq 'replace') {
            Write-Output "[dry-run] update root ``mode = ...`` to ``mode = `"symlink`"`` in $ConfigFile (with backup)"
        }
        else {
            Write-Output "[dry-run] prepend ``mode = `"symlink`"`` to $ConfigFile (with backup)"
        }
        return
    }

    $backupFile = "$ConfigFile.bak.$(Get-Date -Format 'yyyyMMdd-HHmmss')"
    Copy-Item -LiteralPath $ConfigFile -Destination $backupFile -Force
    Write-Output "[backup] saved $backupFile"

    if ($action -eq 'replace') {
        $newLines = [string[]]$lines.Clone()
        $newLines[$replaceIndex] = 'mode = "symlink"'
    }
    else {
        $newLines = @('mode = "symlink"', '') + $lines
    }

    $updatedContent = ($newLines -join $newline)
    if ($hadTrailingNewline -and -not $updatedContent.EndsWith($newline)) {
        $updatedContent += $newline
    }

    $utf8NoBom = [System.Text.UTF8Encoding]::new($false)
    [System.IO.File]::WriteAllText($ConfigFile, $updatedContent, $utf8NoBom)

    $actualMode = ''
    try {
        $actualMode = Invoke-ChezmoiCapture -Arguments @('execute-template', '{{ .chezmoi.config.mode }}')
    }
    catch {
        $actualMode = ''
    }

    if ($actualMode -ne 'symlink') {
        Copy-Item -LiteralPath $backupFile -Destination $ConfigFile -Force
        Write-Error "failed to verify mode = `"symlink`" after updating $ConfigFile (got `"$actualMode`"); restored from backup"
        exit 1
    }

    Write-Output "[ok] configured mode = `"symlink`" in $ConfigFile"
}

function Sync-ConfigState {
    param(
        [Parameter(Mandatory = $true)]
        [string]$SourceDir,

        [Parameter(Mandatory = $true)]
        [bool]$IsDryRun
    )

    $templateFile = Join-Path $SourceDir '.chezmoi.toml.tmpl'
    if (-not (Test-Path -LiteralPath $templateFile -PathType Leaf)) {
        Write-Output "[skip] config template not found: $templateFile"
        return
    }

    $sha256 = (Get-FileHash -LiteralPath $templateFile -Algorithm SHA256).Hash.ToLowerInvariant()
    $jsonValue = "{`"configTemplateContentsSHA256`":`"$sha256`"}"

    if ($IsDryRun) {
        Write-Output "[dry-run] sync chezmoi configState SHA-256 to $sha256"
        return
    }

    $psVersion = $PSVersionTable.PSVersion
    if ($psVersion.Major -lt 7 -or ($psVersion.Major -eq 7 -and $psVersion.Minor -lt 3)) {
        $cliValue = $jsonValue.Replace('"', '\"')
    }
    else {
        $cliValue = $jsonValue
    }

    $prevPreference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & chezmoi state set --bucket=configState --key=configState "--value=$cliValue" 2>$null
        $exitCode = $LASTEXITCODE
    }
    finally {
        $ErrorActionPreference = $prevPreference
    }

    if ($exitCode -ne 0) {
        throw "chezmoi state set failed with exit code $exitCode"
    }

    $storedValue = Invoke-ChezmoiCapture -Arguments @('state', 'get', '--bucket=configState', '--key=configState')
    if ($storedValue -ne $jsonValue) {
        throw "verified configState mismatch: expected '$jsonValue', got '$storedValue'"
    }

    Write-Output "[ok] synced chezmoi configState template SHA-256 ($sha256)"
}

function Invoke-ApplySymlinkMode {
    param(
        [Parameter(Mandatory = $true)]
        [bool]$IsDryRun
    )

    $prevPreference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        if ($IsDryRun) {
            Write-Output '[dry-run] running: chezmoi apply --dry-run --mode=symlink -v'
            & chezmoi apply --dry-run --mode=symlink -v 2>$null
            $exitCode = $LASTEXITCODE
        }
        else {
            Write-Output '[run] sudo chezmoi apply --mode=symlink -v'
            & sudo chezmoi apply --mode=symlink -v
            $exitCode = $LASTEXITCODE
        }
    }
    finally {
        $ErrorActionPreference = $prevPreference
    }

    if ($exitCode -ne 0) {
        throw "chezmoi apply failed with exit code $exitCode"
    }
}

function Remove-LegacyMyDotfiles {
    param(
        [Parameter(Mandatory = $true)]
        [string]$DestDir,

        [Parameter(Mandatory = $true)]
        [bool]$IsDryRun
    )

    $legacyFiles = @(
        @('mydotfiles', '.prototools'),
        @('mydotfiles', 'claude', 'settings.json'),
        @('mydotfiles', 'ghostty', 'config'),
        @('mydotfiles', 'sh', 'zprofile.sh'),
        @('mydotfiles', 'sh', 'zshrc.sh'),
        @('mydotfiles', 'windows', 'winget-export.json'),
        @('mydotfiles', 'agents', 'AGENTS.md'),
        @('mydotfiles', 'agents', 'claude.md'),
        @('mydotfiles', 'agents', 'codex.md'),
        @('mydotfiles', 'agents', 'opencode.md'),
        @('mydotfiles', 'nu', 'config.nu'),
        @('mydotfiles', 'nu', 'env.nu'),
        @('mydotfiles', 'zed', 'settings.json')
    )

    $legacyDirs = @(
        @('mydotfiles', 'agents'),
        @('mydotfiles', 'claude'),
        @('mydotfiles', 'ghostty'),
        @('mydotfiles', 'windows'),
        @('mydotfiles', 'zed')
    )

    $plannedRemovalSet = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)

    foreach ($segments in $legacyFiles) {
        $fullPath = $DestDir
        foreach ($segment in $segments) {
            $fullPath = Join-Path $fullPath $segment
        }

        $item = Get-Item -LiteralPath $fullPath -Force -ErrorAction SilentlyContinue
        if ($null -eq $item -or $item.PSIsContainer) {
            continue
        }

        if ($IsDryRun) {
            $null = $plannedRemovalSet.Add($item.FullName)
            Write-Output "[dry-run] remove file $fullPath"
        }
        else {
            Remove-Item -LiteralPath $fullPath -Force
            Write-Output "[ok] removed legacy file $fullPath"
        }
    }

    foreach ($segments in $legacyDirs) {
        $fullDir = $DestDir
        foreach ($segment in $segments) {
            $fullDir = Join-Path $fullDir $segment
        }

        $dirItem = Get-Item -LiteralPath $fullDir -Force -ErrorAction SilentlyContinue
        if ($null -eq $dirItem) {
            continue
        }

        $isReparsePoint = ($dirItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0
        if (-not $dirItem.PSIsContainer -or $isReparsePoint) {
            continue
        }

        $entries = @(Get-ChildItem -LiteralPath $fullDir -Force)
        if ($IsDryRun) {
            $remaining = @($entries | Where-Object { -not $plannedRemovalSet.Contains($_.FullName) })
            if ($remaining.Count -eq 0) {
                Write-Output "[dry-run] rmdir $fullDir"
            }
            else {
                Write-Output "[dry-run] keep $fullDir (contains other entries)"
            }
        }
        else {
            if ($entries.Count -eq 0) {
                Remove-Item -LiteralPath $fullDir
                Write-Output "[ok] removed empty legacy directory $fullDir"
            }
            else {
                Write-Output "[keep] $fullDir (directory is not empty; inspect manually)"
            }
        }
    }
}

$isDryRun = [bool]$DryRun
$showHelp = [bool]$Help

foreach ($arg in $ExtraArgs) {
    switch ($arg) {
        '--dry-run' { $isDryRun = $true }
        '-n' { $isDryRun = $true }
        '--help' { $showHelp = $true }
        '-h' { $showHelp = $true }
        default {
            Write-Error "unknown option: $arg"
            Show-Usage
            exit 2
        }
    }
}

if ($showHelp) {
    Show-Usage
    exit 0
}

if (-not (Get-Command chezmoi -ErrorAction SilentlyContinue)) {
    Write-Error 'chezmoi is not installed or not in PATH'
    exit 1
}

if (-not $isDryRun -and -not (Get-Command sudo -ErrorAction SilentlyContinue)) {
    Write-Error 'sudo is required on Windows for symlink apply and was not found in PATH'
    exit 1
}

$configFile = Invoke-ChezmoiCapture -Arguments @('execute-template', '{{ .chezmoi.configFile }}')
$destDir = Invoke-ChezmoiCapture -Arguments @('execute-template', '{{ .chezmoi.destDir }}')
$sourceDir = Invoke-ChezmoiCapture -Arguments @('source-path')

if ([string]::IsNullOrWhiteSpace($configFile) -or [string]::IsNullOrWhiteSpace($destDir) -or [string]::IsNullOrWhiteSpace($sourceDir)) {
    Write-Error "failed to resolve chezmoi paths (configFile='$configFile', destDir='$destDir', sourceDir='$sourceDir')"
    exit 1
}

Update-ChezmoiConfig -ConfigFile $configFile -IsDryRun $isDryRun
Sync-ConfigState -SourceDir $sourceDir -IsDryRun $isDryRun
Invoke-ApplySymlinkMode -IsDryRun $isDryRun
Remove-LegacyMyDotfiles -DestDir $destDir -IsDryRun $isDryRun
