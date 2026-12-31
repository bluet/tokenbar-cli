# One-line installer for Tokenbar CLI (`tokenbar.exe`) on Windows.
# Usage:
#   irm https://tokenbar.me/install.ps1 | iex
#   irm https://raw.githubusercontent.com/bluet/tokenbar-cli/main/scripts/install.ps1 | iex
#
# Parameters / environment overrides:
#   -Version / TOKENBAR_VERSION         Release version (e.g. 0.8.6; default: 0.8.6)
#   -Repo / TOKENBAR_REPO               GitHub owner/repo (default: bluet/tokenbar-cli)
#   -InstallDir / TOKENBAR_INSTALL_DIR  Destination directory (default: $env:LOCALAPPDATA\Tokenbar\bin)
#   -BaseUrl / TOKENBAR_BASE_URL        Custom release download base URL (HTTPS only unless TOKENBAR_INSTALL_ALLOW_FILE=1)
#   -Aliases / TOKENBAR_ALIASES         Space-separated short aliases to best-effort shim (default: "tbr tkb tb")
#   -NoAlias / TOKENBAR_NO_ALIAS        Set to 1 (or pass -NoAlias) to disable creating short aliases
#   TOKENBAR_INSTALL_ALLOW_FILE         Set to 1 to allow file:// BaseUrl for local offline verification

[CmdletBinding()]
param(
    [string]$Version = "0.8.6",
    [string]$InstallDir = "",
    [string]$Repo = "bluet/tokenbar-cli",
    [string]$BaseUrl = "",
    [string]$Aliases = "",
    [switch]$NoAlias
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {
    # Modern .NET / PowerShell Core delegates TLS version negotiation to the OS.
}

if (-not $PSBoundParameters.ContainsKey("Version") -and -not [string]::IsNullOrEmpty($env:TOKENBAR_VERSION)) {
    $Version = $env:TOKENBAR_VERSION
}
if (-not $PSBoundParameters.ContainsKey("Repo") -and -not [string]::IsNullOrEmpty($env:TOKENBAR_REPO)) {
    $Repo = $env:TOKENBAR_REPO
}
if (-not $PSBoundParameters.ContainsKey("BaseUrl") -and -not [string]::IsNullOrEmpty($env:TOKENBAR_BASE_URL)) {
    $BaseUrl = $env:TOKENBAR_BASE_URL
}
if (-not $PSBoundParameters.ContainsKey("InstallDir") -or [string]::IsNullOrWhiteSpace($InstallDir)) {
    if (-not [string]::IsNullOrEmpty($env:TOKENBAR_INSTALL_DIR)) {
        $InstallDir = $env:TOKENBAR_INSTALL_DIR
    } else {
        if ([string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
            throw "LOCALAPPDATA is not set; pass -InstallDir explicitly."
        }
        $InstallDir = Join-Path $env:LOCALAPPDATA "Tokenbar\bin"
    }
}

$AllowFile = ($env:TOKENBAR_INSTALL_ALLOW_FILE -eq "1")
$Version = $Version -replace '^v', ''
if (-not $PSBoundParameters.ContainsKey("Aliases") -or [string]::IsNullOrWhiteSpace($Aliases)) {
    if (-not [string]::IsNullOrWhiteSpace($env:TOKENBAR_ALIASES)) {
        $Aliases = $env:TOKENBAR_ALIASES
    } else {
        $Aliases = "tbr tkb tb"
    }
}
$DisableAliases = $NoAlias.IsPresent -or ($env:TOKENBAR_NO_ALIAS -eq "1")

# Validate Repo and Version strictly before constructing URLs or filenames.
if ($Repo -notmatch '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$') {
    throw "Invalid TOKENBAR_REPO '$Repo'"
}
if ($Version -eq "." -or $Version -eq ".." -or $Version -notmatch '^[0-9A-Za-z._+-]+$') {
    throw "Invalid TOKENBAR_VERSION '$Version'"
}

function Get-TokenbarArch {
    $osArch = $null
    try {
        $osArch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
    } catch {
        $osArch = $null
    }

    switch -Regex ($osArch) {
        '^X64$'   { return "amd64" }
        '^Arm64$' { return "arm64" }
    }

    $envArch = if (-not [string]::IsNullOrEmpty($env:PROCESSOR_ARCHITEW6432)) {
        $env:PROCESSOR_ARCHITEW6432
    } else {
        $env:PROCESSOR_ARCHITECTURE
    }

    switch -Regex ($envArch) {
        '^(AMD64|x86_64)$' { return "amd64" }
        '^(ARM64|aarch64)$' { return "arm64" }
        default {
            throw "Unsupported Windows architecture '$envArch' (supported: amd64, arm64)"
        }
    }
}

function Invoke-TokenbarDownload {
    param(
        [Parameter(Mandatory = $true)][string]$Url,
        [Parameter(Mandatory = $true)][string]$Dest
    )

    if ($Url.StartsWith("https://", [System.StringComparison]::OrdinalIgnoreCase)) {
        Invoke-WebRequest -Uri $Url -OutFile $Dest -UseBasicParsing
        return
    }
    if ($Url.StartsWith("file://", [System.StringComparison]::OrdinalIgnoreCase)) {
        if (-not $AllowFile) {
            throw "file:// URLs are forbidden unless TOKENBAR_INSTALL_ALLOW_FILE=1 is set"
        }
        $localPath = ([System.Uri]$Url).LocalPath
        if (-not (Test-Path -LiteralPath $localPath -PathType Leaf)) {
            throw "Local file not found: $localPath"
        }
        Copy-Item -LiteralPath $localPath -Destination $Dest -Force
        return
    }
    throw "Refused insecure download URL '$Url' (only https:// is permitted)"
}

$Arch = Get-TokenbarArch
$Archive = "tokenbar_${Version}_windows_${Arch}.zip"

if (-not [string]::IsNullOrWhiteSpace($BaseUrl)) {
    $ResolvedBaseUrl = $BaseUrl.TrimEnd('/')
} else {
    $ResolvedBaseUrl = "https://github.com/$Repo/releases/download/v$Version"
}

$TmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("tokenbar-install-" + [System.Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $TmpDir -Force | Out-Null

try {
    $ArchivePath = Join-Path $TmpDir $Archive
    $SumsPath = Join-Path $TmpDir "SHA256SUMS"
    $ExtractDir = Join-Path $TmpDir "extract"

    Write-Host "Installing tokenbar v$Version (windows/$Arch)..."
    Invoke-TokenbarDownload -Url "$ResolvedBaseUrl/$Archive" -Dest $ArchivePath
    Invoke-TokenbarDownload -Url "$ResolvedBaseUrl/SHA256SUMS" -Dest $SumsPath

    $ExpectedSha = ""
    foreach ($line in (Get-Content -LiteralPath $SumsPath)) {
        $trimmed = $line.Trim()
        if ([string]::IsNullOrEmpty($trimmed)) { continue }
        $parts = $trimmed -split '\s+', 2
        if ($parts.Count -ne 2) { continue }
        $fname = $parts[1].TrimStart('*')
        if ($fname -eq $Archive) {
            $ExpectedSha = $parts[0]
            break
        }
    }

    if ([string]::IsNullOrEmpty($ExpectedSha)) {
        throw "SHA256SUMS does not contain an entry for $Archive"
    }
    if ($ExpectedSha -notmatch '^[0-9A-Fa-f]{64}$') {
        throw "Invalid SHA-256 format in SHA256SUMS for $Archive"
    }
    $ExpectedSha = $ExpectedSha.ToLowerInvariant()

    $ActualSha = (Get-FileHash -LiteralPath $ArchivePath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($ActualSha -ne $ExpectedSha) {
        throw "SHA-256 checksum mismatch for $Archive`n  expected: $ExpectedSha`n  actual:   $ActualSha"
    }
    Write-Host "Verified SHA-256 ($ActualSha)"

    # Inspect archive members before extraction: forbid absolute paths and '..' traversal.
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $FoundExe = $false
    $Zip = [System.IO.Compression.ZipFile]::OpenRead($ArchivePath)
    try {
        if ($Zip.Entries.Count -eq 0) {
            throw "Archive $Archive is empty"
        }
        foreach ($entry in $Zip.Entries) {
            $name = $entry.FullName
            if ($name.StartsWith("/") -or $name.StartsWith("\") -or $name -match '^[A-Za-z]:') {
                throw "Refused archive member with absolute path: $name"
            }
            $segments = @($name -split '[/\\]')
            foreach ($seg in $segments) {
                if ($seg -eq "..") {
                    throw "Refused archive member with parent traversal: $name"
                }
            }
            if ($name -eq "tokenbar.exe" -or $name -eq "./tokenbar.exe") {
                $FoundExe = $true
            }
        }
    } finally {
        $Zip.Dispose()
    }

    if (-not $FoundExe) {
        throw "Archive $Archive did not contain 'tokenbar.exe' binary"
    }

    Expand-Archive -LiteralPath $ArchivePath -DestinationPath $ExtractDir -Force

    $ExtractedExe = Join-Path $ExtractDir "tokenbar.exe"
    if (-not (Test-Path -LiteralPath $ExtractedExe -PathType Leaf)) {
        throw "Extracted 'tokenbar.exe' is missing"
    }
    $ExtractedItem = Get-Item -LiteralPath $ExtractedExe -Force
    if (($ExtractedItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "Extracted 'tokenbar.exe' is a symlink or reparse point"
    }

    if (Test-Path -LiteralPath $InstallDir) {
        $ExistingDir = Get-Item -LiteralPath $InstallDir -Force
        if (($ExistingDir.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw "Refused symlink or reparse point at InstallDir: $InstallDir"
        }
        if (-not $ExistingDir.PSIsContainer) {
            throw "InstallDir exists and is not a directory: $InstallDir"
        }
    } else {
        New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
    }

    $PathSeparators = [char[]]@('\', '/')
    $ResolvedInstallDir = (Resolve-Path -LiteralPath $InstallDir).ProviderPath
    if ($ResolvedInstallDir -notmatch '^[A-Za-z]:\\$') {
        $ResolvedInstallDir = $ResolvedInstallDir.TrimEnd($PathSeparators)
    }
    $ResolvedDirItem = Get-Item -LiteralPath $ResolvedInstallDir -Force
    if (($ResolvedDirItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "Refused symlink or reparse point at resolved InstallDir: $ResolvedInstallDir"
    }
    if ($ResolvedInstallDir.Contains(';')) {
        throw "InstallDir must not contain semicolons: $ResolvedInstallDir"
    }

    $DestExe = Join-Path $ResolvedInstallDir "tokenbar.exe"
    if (Test-Path -LiteralPath $DestExe) {
        $ExistingDest = Get-Item -LiteralPath $DestExe -Force
        if (($ExistingDest.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw "Refused symlink or reparse point at destination binary: $DestExe"
        }
        if ($ExistingDest.PSIsContainer) {
            throw "Destination binary path is a directory: $DestExe"
        }
    }

    Copy-Item -LiteralPath $ExtractedExe -Destination $DestExe -Force

    # Verify the installed binary works BEFORE installing aliases or modifying persistent User PATH
    # (PS 5.1 does not throw on non-zero exit).
    $InstalledVersion = & $DestExe version
    if ($LASTEXITCODE -ne 0) {
        throw "Installed tokenbar failed version verification (exit code $LASTEXITCODE)"
    }

    # Best-effort, strictly non-clobbering short CLI aliases via zero-privilege .cmd shims.
    $AliasSummary = New-Object System.Collections.Generic.List[string]
    if ($DisableAliases) {
        $AliasSummary.Add("disabled (TOKENBAR_NO_ALIAS=1)")
    } else {
        $ShimMarker = "REM tokenbar-managed-alias"
        $ShimContent = "@echo off`r`n$ShimMarker`r`n`"%~dp0tokenbar.exe`" %*`r`n"
        $SeenAliases = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
        $Candidates = @($Aliases -split '\s+' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
        foreach ($alias in $Candidates) {
            if (-not $SeenAliases.Add($alias)) {
                continue
            }
            if ($alias -eq "tokenbar") {
                continue
            }
            if ($alias -cnotmatch '^[a-z0-9][a-z0-9_-]*$') {
                $AliasSummary.Add("skipped $alias (invalid alias name)")
                continue
            }

            $AliasCmdPath = Join-Path $ResolvedInstallDir "$alias.cmd"
            $ConflictPath = $null
            foreach ($otherPath in @(
                (Join-Path $ResolvedInstallDir "$alias.exe"),
                (Join-Path $ResolvedInstallDir "$alias.bat"),
                (Join-Path $ResolvedInstallDir "$alias.ps1"),
                (Join-Path $ResolvedInstallDir $alias)
            )) {
                if ($null -ne (Get-Item -LiteralPath $otherPath -Force -ErrorAction SilentlyContinue)) {
                    $ConflictPath = $otherPath
                    break
                }
            }
            if ($null -ne $ConflictPath) {
                $AliasSummary.Add("skipped $alias (existing file at $ConflictPath)")
                continue
            }

            $existingAliasItem = Get-Item -LiteralPath $AliasCmdPath -Force -ErrorAction SilentlyContinue
            if ($null -ne $existingAliasItem) {
                $isReparse = (($existingAliasItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)
                if ($existingAliasItem.PSIsContainer -or $isReparse) {
                    $AliasSummary.Add("skipped $alias (existing file at $AliasCmdPath)")
                    continue
                }
                $existingContent = Get-Content -LiteralPath $AliasCmdPath -Raw -ErrorAction SilentlyContinue
                if ($null -ne $existingContent -and ($existingContent -replace "`r`n", "`n") -eq ($ShimContent -replace "`r`n", "`n")) {
                    $AliasSummary.Add("linked $alias -> tokenbar.exe")
                } else {
                    $AliasSummary.Add("skipped $alias (existing file at $AliasCmdPath)")
                }
                continue
            }

            $existingCmds = @(Get-Command -Name $alias -CommandType Application,ExternalScript,Cmdlet,Function -ErrorAction SilentlyContinue)
            if ($existingCmds.Count -gt 0) {
                $provider = if (-not [string]::IsNullOrEmpty($existingCmds[0].Source)) {
                    $existingCmds[0].Source
                } else {
                    $existingCmds[0].Name
                }
                $AliasSummary.Add("skipped $alias (already provided by $provider)")
                continue
            }

            $shimStream = $null
            try {
                $shimStream = [System.IO.File]::Open(
                    $AliasCmdPath,
                    [System.IO.FileMode]::CreateNew,
                    [System.IO.FileAccess]::Write,
                    [System.IO.FileShare]::None
                )
                $shimBytes = [System.Text.Encoding]::ASCII.GetBytes($ShimContent)
                $shimStream.Write($shimBytes, 0, $shimBytes.Length)
                $shimStream.Flush()
                $AliasSummary.Add("linked $alias -> tokenbar.exe")
            } catch {
                $AliasSummary.Add("skipped $alias (could not safely create shim)")
            } finally {
                if ($null -ne $shimStream) {
                    $shimStream.Dispose()
                }
            }
        }
    }

    $NormalizedInstallDir = $ResolvedInstallDir
    $UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $UserEntries = @()
    if (-not [string]::IsNullOrEmpty($UserPath)) {
        $UserEntries = @($UserPath -split ';' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    }
    $AlreadyInUserPath = $false
    foreach ($entry in $UserEntries) {
        $candidate = $entry.Trim()
        try {
            $norm = [System.IO.Path]::GetFullPath($candidate)
        } catch {
            $norm = $candidate
        }
        if ($norm -notmatch '^[A-Za-z]:\\$') {
            $norm = $norm.TrimEnd($PathSeparators)
        }
        if ($norm.Equals($NormalizedInstallDir, [System.StringComparison]::OrdinalIgnoreCase)) {
            $AlreadyInUserPath = $true
            break
        }
    }
    if (-not $AlreadyInUserPath) {
        $NewUserPath = if ($UserEntries.Count -gt 0) {
            ($UserEntries -join ';') + ';' + $NormalizedInstallDir
        } else {
            $NormalizedInstallDir
        }
        [Environment]::SetEnvironmentVariable("Path", $NewUserPath, "User")
        Write-Host "Added $NormalizedInstallDir to your PATH (open a new terminal to use 'tokenbar' everywhere)."
    }

    $ProcEntries = @()
    if (-not [string]::IsNullOrEmpty($env:Path)) {
        $ProcEntries = @($env:Path -split ';' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    }
    $InProcPath = $false
    foreach ($entry in $ProcEntries) {
        $procNorm = $entry.Trim()
        if ($procNorm -notmatch '^[A-Za-z]:\\$') {
            $procNorm = $procNorm.TrimEnd($PathSeparators)
        }
        if ($procNorm.Equals($NormalizedInstallDir, [System.StringComparison]::OrdinalIgnoreCase)) {
            $InProcPath = $true
            break
        }
    }
    if (-not $InProcPath) {
        $env:Path = if ($ProcEntries.Count -gt 0) {
            ($ProcEntries -join ';') + ';' + $NormalizedInstallDir
        } else {
            $NormalizedInstallDir
        }
    }

    Write-Host "Installed: $InstalledVersion"
    if ($AliasSummary.Count -gt 0) {
        Write-Host ("Aliases: " + ($AliasSummary -join ", "))
    }
} finally {
    if (Test-Path -LiteralPath $TmpDir) {
        Remove-Item -LiteralPath $TmpDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}
