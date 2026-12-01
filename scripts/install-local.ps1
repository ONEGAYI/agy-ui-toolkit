param(
    [switch]$DryRun,
    [string]$TargetDir = "$env:USERPROFILE\.gemini\config\plugins\agy-ui-toolkit"
)

$ErrorActionPreference = 'Stop'
$node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $node) { throw 'node was not found in PATH. Node.js 22 or later is required.' }

$nodeVersion = & $node.Source --version
$nodeExitCode = $LASTEXITCODE
$major = [regex]::Match([string]$nodeVersion, '^v(\d+)\.')
if ($nodeExitCode -ne 0 -or -not $major.Success -or [int]$major.Groups[1].Value -lt 22) {
    throw "Node.js 22 or later is required; detected: $nodeVersion"
}
Write-Output "Node $nodeVersion (OK, requires >= 22)"

$sourceRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$pathComparison = if ($IsWindows) { [StringComparison]::OrdinalIgnoreCase } else { [StringComparison]::Ordinal }
$pathComparer = if ($IsWindows) { [StringComparer]::OrdinalIgnoreCase } else { [StringComparer]::Ordinal }
$rootFiles = @('plugin.json', 'mcp_config.json', 'package.json', 'README.md')
$directories = @('assets', 'skills', 'src')
$githubRepo = 'ONEGAYI/agy-ui-toolkit'
$githubBranch = 'master'
$docsLinkPattern = [regex]'(!?\[[^\]]*\]\()((?:\./)?docs/[^)\s]+)(\s*(?:"[^"]*"|''[^'']*'')?\s*\))'

function Convert-ReadmeForInstall([string]$Content) {
    return $docsLinkPattern.Replace($Content, [System.Text.RegularExpressions.MatchEvaluator]{
        param($match)
        $prefix = $match.Groups[1].Value
        $target = $match.Groups[2].Value
        $suffix = $match.Groups[3].Value
        $hashIndex = $target.IndexOf('#')
        $relPath = if ($hashIndex -ge 0) { $target.Substring(0, $hashIndex) } else { $target }
        $fragment = if ($hashIndex -ge 0) { $target.Substring($hashIndex + 1) } else { $null }
        if ($relPath.StartsWith('./')) { $relPath = $relPath.Substring(2) }
        $encodedPath = ($relPath -split '/' | ForEach-Object { [Uri]::EscapeDataString($_) }) -join '/'
        $base = if ($prefix.StartsWith('![')) {
            "https://raw.githubusercontent.com/$githubRepo/$githubBranch"
        } else {
            "https://github.com/$githubRepo/blob/$githubBranch"
        }
        $remoteUrl = "$base/$encodedPath"
        if ($null -ne $fragment) {
            $remoteUrl = "$remoteUrl#$([Uri]::EscapeDataString($fragment))"
        }
        return "$prefix$remoteUrl$suffix"
    })
}

function Test-BelowRoot([string]$Path, [string]$Root) {
    return $Path.StartsWith($Root + [IO.Path]::DirectorySeparatorChar, $pathComparison)
}

if ([string]::IsNullOrWhiteSpace($TargetDir) -or ($IsWindows -and $TargetDir -match '^[\\/]{2}[?.][\\/]')) {
    throw 'TargetDir must be a non-empty filesystem directory path.'
}
$provider = $drive = $null
$resolvedTarget = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($TargetDir, [ref]$provider, [ref]$drive)
if ($provider.Name -ne 'FileSystem') {
    throw 'TargetDir must be a filesystem directory path.'
}
$targetRoot = [IO.Path]::TrimEndingDirectorySeparator($resolvedTarget)
$volumeRoot = [IO.Path]::GetPathRoot($targetRoot)
if ($IsWindows -and $volumeRoot -notmatch '^[a-zA-Z]:\\$') {
    throw "TargetDir must use a local drive path: $targetRoot"
}
if ($targetRoot.Equals([IO.Path]::TrimEndingDirectorySeparator($volumeRoot), $pathComparison) -or
    ($env:USERPROFILE -and $targetRoot.Equals(
        [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath($env:USERPROFILE)), $pathComparison))) {
    throw "TargetDir cannot be a volume or USERPROFILE root: $targetRoot"
}
if ($IsWindows -and $targetRoot.Substring($volumeRoot.Length) -match '[:]|[ .](?:[\\/]|$)') {
    throw "TargetDir contains an ambiguous Windows path component: $targetRoot"
}
if ($sourceRoot.Equals($targetRoot, $pathComparison) -or (Test-BelowRoot $sourceRoot $targetRoot) -or
    (Test-BelowRoot $targetRoot $sourceRoot)) {
    throw "TargetDir cannot overlap the source repository: $targetRoot"
}

function Get-TargetPath([string]$Path) {
    $fullPath = [IO.Path]::GetFullPath($Path)
    if (-not (Test-BelowRoot $fullPath $targetRoot)) {
        throw "Path is outside TargetDir: $fullPath"
    }
    return $fullPath
}

function Assert-NotReparsePoint([string]$Path, [IO.FileAttributes]$Attributes) {
    if ($Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "ReparsePoint is not allowed in the install path: $Path"
    }
}

function Get-CheckedAttributes([string]$Path) {
    $parts = [System.Collections.Generic.List[string]]::new()
    for ($part = $Path; $part; $part = [IO.Path]::GetDirectoryName($part)) { $parts.Add($part) }
    for ($i = $parts.Count - 1; $i -ge 0; $i--) {
        $part = $parts[$i]
        try { $attributes = [IO.File]::GetAttributes($part) }
        catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] {
            if ($i -eq $parts.Count - 1) { throw }
            return $null
        }
        Assert-NotReparsePoint $part $attributes
        if ($i -gt 0 -and -not ($attributes -band [IO.FileAttributes]::Directory)) {
            throw "Install path parent is not a directory: $part"
        }
    }
    return $attributes
}

function Get-TargetEntries([string]$Directory) {
    foreach ($entry in (Get-ChildItem -LiteralPath $Directory -Force)) {
        $fullPath = Get-TargetPath $entry.FullName
        Assert-NotReparsePoint $fullPath $entry.Attributes
        # Do not recurse through an unchecked path; yield children before their parent.
        if ($entry.PSIsContainer) { Get-TargetEntries $fullPath }
        $entry
    }
}

$targetAttributes = Get-CheckedAttributes $targetRoot
if ($null -ne $targetAttributes -and -not ($targetAttributes -band [IO.FileAttributes]::Directory)) {
    throw "TargetDir is not a directory: $targetRoot"
}
$existing = @(if ($null -ne $targetAttributes) { Get-TargetEntries $targetRoot })

$manifest = @(
    foreach ($name in $rootFiles) {
        Get-Item -LiteralPath (Join-Path $sourceRoot $name)
    }
    foreach ($name in $directories) {
        Get-ChildItem -LiteralPath (Join-Path $sourceRoot $name) -File -Recurse
    }
)

$wantedFiles = [System.Collections.Generic.HashSet[string]]::new($pathComparer)
$wantedDirectories = [System.Collections.Generic.HashSet[string]]::new($pathComparer)
$copies = @(
    foreach ($file in ($manifest | Sort-Object FullName)) {
        $relative = [IO.Path]::GetRelativePath($sourceRoot, $file.FullName)
        if ($relative -match '(^|[\\/])(\.git|tests|docs|node_modules|\.tmp)([\\/]|$)' -or $file.Extension -eq '.log') {
            continue
        }
        $destination = Get-TargetPath (Join-Path $targetRoot $relative)
        [void]$wantedFiles.Add($destination)
        for ($parent = [IO.Path]::GetDirectoryName($destination); (Test-BelowRoot $parent $targetRoot);
             $parent = [IO.Path]::GetDirectoryName($parent)) {
            [void]$wantedDirectories.Add($parent)
        }
        @{ Source = $file.FullName; Destination = $destination; Relative = $relative }
    }
)

foreach ($entry in $existing) {
    $fullPath = Get-TargetPath $entry.FullName
    $keep = if ($entry.PSIsContainer) { $wantedDirectories.Contains($fullPath) } else { $wantedFiles.Contains($fullPath) }
    if ($keep) { continue }
    if ($DryRun) {
        Write-Output "[DryRun][Remove] $fullPath"
        continue
    }
    if ($null -eq (Get-CheckedAttributes $fullPath)) { continue }
    if ($entry.PSIsContainer) {
        [IO.Directory]::Delete($fullPath, $false)
    } else {
        Remove-Item -LiteralPath $fullPath -Force
    }
}

foreach ($copy in $copies) {
    if ($DryRun) {
        Write-Output ("[DryRun][Copy] {0} -> {1}" -f $copy.Source, $copy.Destination)
        continue
    }
    $attributes = Get-CheckedAttributes $copy.Destination
    if ($attributes -band [IO.FileAttributes]::Directory) {
        throw "Install destination is a directory: $($copy.Destination)"
    }
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($copy.Destination))
    # Replace the directory entry without writing through a destination hard link.
    $temp = "$($copy.Destination).tmp.$([guid]::NewGuid().ToString('N'))"
    try {
        if ($copy.Relative -eq 'README.md') {
            $utf8NoBom = [System.Text.UTF8Encoding]::new($false)
            $content = [IO.File]::ReadAllText($copy.Source, $utf8NoBom)
            [IO.File]::WriteAllText($temp, (Convert-ReadmeForInstall $content), $utf8NoBom)
        } else {
            [IO.File]::Copy($copy.Source, $temp)
        }
        [IO.File]::Move($temp, $copy.Destination, $true)
    } finally {
        [IO.File]::Delete($temp)
    }
}

if ($DryRun) {
    Write-Output "DryRun complete: $($copies.Count) files checked; destination unchanged."
} else {
    Write-Output "Installed $($copies.Count) files to $targetRoot"
}
