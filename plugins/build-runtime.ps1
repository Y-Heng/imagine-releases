#requires -Version 5.1
[CmdletBinding()]
param(
    [ValidateSet('document', 'image', 'all')][string]$Category = 'all',
    [string]$CachePath,
    [string]$OutputPath,
    [switch]$Offline
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT' -or $env:PROCESSOR_ARCHITECTURE -ne 'AMD64' -or -not [Environment]::Is64BitProcess) {
    throw 'Run this script in 64-bit PowerShell on Windows x64.'
}
if (-not $CachePath) { $CachePath = Join-Path $PSScriptRoot '.engine-cache' }
if (-not $OutputPath) { $OutputPath = Join-Path $PSScriptRoot 'dist' }
$tar = Join-Path $env:SystemRoot 'System32\tar.exe'
$msiexec = Join-Path $env:SystemRoot 'System32\msiexec.exe'
$expand = Join-Path $env:SystemRoot 'System32\expand.exe'
$utf8 = [Text.UTF8Encoding]::new($false)
$sources = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'engine-sources.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$versions = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'runtime-versions.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$notice = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'THIRD-PARTY.txt') -Raw -Encoding UTF8
Add-Type -AssemblyName System.IO.Compression.FileSystem

function Assert-PlainPath($item) {
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Reparse point: $($item.FullName)" }
}

function Assert-Segment([string]$name) {
    if (-not $name -or $name -match '[\x00-\x1f\x7f<>:"/\\|?*]|[ .]$' -or
        $name -match '^(?i:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[0-9\u00b9\u00b2\u00b3]|LPT[0-9\u00b9\u00b2\u00b3]) *(?:\.|$)') {
        throw "Unsafe Windows path segment: '$name'"
    }
}

function Get-PlainTree([IO.DirectoryInfo]$dir) {
    Assert-PlainPath $dir
    $names = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($item in $dir.EnumerateFileSystemInfos()) {
        Assert-PlainPath $item
        Assert-Segment $item.Name
        if (-not $names.Add($item.Name)) { throw "Case-colliding name: $($item.FullName)" }
        $item
        if ($item -is [IO.DirectoryInfo]) { Get-PlainTree $item }
    }
}

function New-PlainDirectory([string]$path) {
    $fullPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($path)
    for ($dir = [IO.DirectoryInfo]::new($fullPath); $dir; $dir = $dir.Parent) {
        if ($dir.Exists) { Assert-PlainPath $dir }
    }
    $fullPath = [IO.Directory]::CreateDirectory($fullPath).FullName
    return $fullPath
}

function Assert-Hash([string]$path, [string]$expected) {
    $item = Get-Item -LiteralPath $path -Force
    Assert-PlainPath $item
    if ($item.PSIsContainer -or (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ine $expected) {
        throw "Pinned SHA-256 mismatch: $path. Remove the bad cache file and retry."
    }
}

function Resolve-Source($source) {
    $uri = [Uri]$source.url
    $name = $uri.Segments[-1]
    if ($uri.Scheme -ne 'https' -or $name -notmatch '^[A-Za-z0-9][A-Za-z0-9_.-]+$' -or $source.sha256 -cnotmatch '^[a-f0-9]{64}$') {
        throw "Invalid pinned artifact: $($source.url)"
    }
    Assert-Segment $name
    $path = Join-Path $cache $name
    if (-not (Test-Path -LiteralPath $path)) {
        if ($Offline) { throw "Missing pinned cache file: $path" }
        $partial = Join-Path $cache ("download-{0}.partial" -f [Guid]::NewGuid())
        try {
            Invoke-WebRequest -Uri $uri -UseBasicParsing -OutFile $partial
            Assert-Hash $partial $source.sha256
            [IO.File]::Move($partial, $path)
        } finally {
            if ([IO.File]::Exists($partial)) { [IO.File]::Delete($partial) }
        }
    } else {
        Assert-Hash $path $source.sha256
    }
    return $path
}

function Expand-Engine([string]$archive, [string]$destination) {
    $null = [IO.Directory]::CreateDirectory($destination)
    & $tar -xf $archive -C $destination
    if ($LASTEXITCODE -ne 0) { throw "Windows tar extraction failed: $archive" }
}

function Remove-OfficeEditingDictionaries([string]$office) {
    $extensions = Join-Path $office 'share\extensions'
    foreach ($extension in (Get-ChildItem -LiteralPath $extensions -Directory -Filter 'dict-*')) {
        Assert-PlainPath $extension
        $catalog = Join-Path $extension.FullName 'dictionaries.xcu'
        if (-not [IO.File]::Exists($catalog)) { continue }
        Assert-PlainPath (Get-Item -LiteralPath $catalog)
        $config = [Xml.XmlDocument]::new()
        $config.XmlResolver = $null
        $config.Load($catalog)
        $ns = [Xml.XmlNamespaceManager]::new($config.NameTable)
        $ns.AddNamespace('oor', 'http://openoffice.org/2001/registry')
        $nodes = @($config.SelectNodes('/oor:component-data/node[@oor:name="ServiceManager"]/node[@oor:name="Dictionaries"]/node', $ns))
        $discard = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
        $retain = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
        foreach ($node in $nodes) {
            $format = $node.SelectSingleNode('prop[@oor:name="Format"]/value', $ns).InnerText
            $editing = $format -in 'DICT_SPELL', 'DICT_THES'
            foreach ($location in ($node.SelectSingleNode('prop[@oor:name="Locations"]/value', $ns).InnerText.Trim() -split '\s+')) {
                if ($location -notmatch '^%origin%/([A-Za-z0-9_.@()+-]+)$') { throw "Unexpected dictionary location in $catalog" }
                $name = $Matches[1]
                Assert-Segment $name
                if ($editing) {
                    $null = $discard.Add($name)
                    if ($format -eq 'DICT_THES' -and $name.EndsWith('.dat')) {
                        $null = $discard.Add([IO.Path]::ChangeExtension($name, '.idx'))
                    }
                } else { $null = $retain.Add($name) }
            }
            if ($editing) { $null = $node.ParentNode.RemoveChild($node) }
        }
        if ($discard.Count -eq 0) { continue }
        # The hyphenation dictionaries can affect page layout. Keep their data and registration.
        $discard.ExceptWith($retain)
        foreach ($name in $discard) {
            $item = Get-Item -LiteralPath (Join-Path $extension.FullName $name)
            Assert-PlainPath $item
            [IO.File]::Delete($item.FullName)
        }
        $config.Save($catalog)
    }
}

function Trim-Office([string]$office) {
    Remove-OfficeEditingDictionaries $office
    # Keep Windows' Colibre icon set and the common/Chinese/English message resources.
    # Fonts, document locale data, converters, templates and layout resources stay intact.
    Get-ChildItem -LiteralPath (Join-Path $office 'share\config') -Filter 'images_*.zip' -File |
        Where-Object { $_.Name -notlike 'images_colibre*.zip' } |
        ForEach-Object { Assert-PlainPath $_; [IO.File]::Delete($_.FullName) }
    foreach ($locale in (Get-ChildItem -LiteralPath (Join-Path $office 'program\resource') -Directory)) {
        if ($locale.Name -in 'common', 'en_US', 'en_GB', 'en_ZA', 'zh_CN', 'zh_TW') { continue }
        Assert-PlainPath $locale
        $messages = Join-Path $locale.FullName 'LC_MESSAGES'
        if (-not [IO.Directory]::Exists($messages)) { continue }
        Assert-PlainPath (Get-Item -LiteralPath $messages)
        Get-ChildItem -LiteralPath $messages -Filter '*.mo' -File | ForEach-Object {
            Assert-PlainPath $_
            [IO.File]::Delete($_.FullName)
        }
    }
}

function Install-Document([string]$runtime, [string]$work) {
    $msi = Resolve-Source $sources.libreoffice
    $pythonZip = Resolve-Source $sources.python
    $wheels = @($sources.wheels | ForEach-Object { Resolve-Source $_ })
    $office = Join-Path $runtime 'libreoffice'
    $null = [IO.Directory]::CreateDirectory($office)
    $installer = Start-Process -FilePath $msiexec -ArgumentList "/a `"$msi`" TARGETDIR=`"$office`" /qn /norestart REBOOT=ReallySuppress" -Wait -PassThru
    if ($installer.ExitCode -ne 0) { throw "LibreOffice administrative extraction failed: MSI exit $($installer.ExitCode)" }
    $crtNames = @('concrt140.dll', 'msvcp140.dll', 'msvcp140_1.dll', 'msvcp140_2.dll', 'msvcp140_atomic_wait.dll',
        'msvcp140_codecvt_ids.dll', 'vccorlib140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll', 'vcruntime140_threads.dll')
    foreach ($name in $crtNames) {
        $provider = Get-Item -LiteralPath (Join-Path $office "System64\$name") -Force
        Assert-PlainPath $provider
        $provider.CopyTo((Join-Path $office "program\$name")) | Out-Null
    }
    $crtLayout = @(Get-ChildItem -LiteralPath (Join-Path $office 'System'), (Join-Path $office 'System64') -Force)
    # x86 System has a different set of DLLs; only System64 is staged.
    if (@($crtLayout | Where-Object { $_.PSIsContainer -or $_.Name -notin $crtNames }).Count) {
        throw 'Unexpected LibreOffice MSI System/System64 payload.'
    }
    foreach ($dir in 'System', 'System64') {
        $null = @(Get-PlainTree ([IO.DirectoryInfo]::new((Join-Path $office $dir))))
        Remove-Item -LiteralPath (Join-Path $office $dir) -Recurse -Force
    }
    Remove-Item -LiteralPath (Join-Path $office ([IO.Path]::GetFileName($msi)))
    Trim-Office $office

    $python = Join-Path $runtime 'pdf2docx'
    Expand-Engine $pythonZip $python
    # PyMuPDF depends on MSVCP140.dll, which is not in the official Python ZIP.
    [IO.File]::Copy((Join-Path $office 'program\msvcp140.dll'), (Join-Path $python 'msvcp140.dll'))
    $pth = Join-Path $python 'python313._pth'
    [IO.File]::WriteAllText($pth, "python313.zip`r`n.`r`n.\Lib\site-packages`r`n", $utf8)
    $site = Join-Path $python 'Lib\site-packages'
    $null = [IO.Directory]::CreateDirectory($site)
    foreach ($wheel in $wheels) {
        $filename = [IO.Path]::GetFileName($wheel)
        if ($filename -cnotmatch '^([a-z0-9_]+-[0-9.]+)-(py3-none-any|cp313-cp313-win_amd64|cp(?:37|310)-abi3-win_amd64)\.whl$') {
            throw "Wheel not compatible with the pinned Windows x64 CPython: $filename"
        }
        $stem = $Matches[1]
        $zip = [IO.Compression.ZipFile]::OpenRead($wheel)
        try {
            foreach ($entry in $zip.Entries) {
                if ($entry.FullName.EndsWith('/')) { continue } # Empty directories do not affect imports.
                # Schema validation is not used by pdf2docx. Omit the whole optional
                # module rather than leave it importing unlicensed stylesheets.
                if ($stem -eq 'lxml-6.2.1' -and $entry.FullName.StartsWith('lxml/isoschematron/', [StringComparison]::Ordinal)) { continue }
                $segments = $entry.FullName.Split('/')
                foreach ($segment in $segments) { Assert-Segment $segment }
                $target = $site
                if ($segments[0].EndsWith('.data')) {
                    # The pinned fonttools wheel ships a data-scheme man page; preserve it.
                    if ($segments.Count -lt 3 -or $segments[0] -cne "$stem.data" -or $segments[1] -cne 'data') {
                        throw "Unsupported wheel relocation: $filename $($entry.FullName)"
                    }
                    $target = $python
                    $segments = $segments[2..($segments.Count - 1)]
                }
                $dest = Join-Path $target ($segments -join '\')
                $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($dest))
                [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $dest, $false)
            }
        } finally {
            $zip.Dispose()
        }
        foreach ($info in 'METADATA', 'WHEEL', 'RECORD') {
            if (-not [IO.File]::Exists((Join-Path $site "$stem.dist-info\$info"))) { throw "Missing wheel metadata: $filename $info" }
        }
    }
    # pdf2docx processes pages and still images; this dynamically loaded video backend is unused.
    Get-ChildItem -LiteralPath (Join-Path $site 'cv2') -Filter 'opencv_videoio_ffmpeg*.dll' -File | ForEach-Object {
        Assert-PlainPath $_
        [IO.File]::Delete($_.FullName)
    }

    # The wheel's COPYING is a dual-license label; ship the full AGPL text from its sdist.
    $source = Resolve-Source $sources.pymupdfSource
    $license = 'pymupdf-1.27.2.3/COPYING'
    & $tar -xf $source -C $work $license
    if ($LASTEXITCODE -ne 0) { throw 'PyMuPDF license extraction failed.' }
    $licenseFile = Get-Item -LiteralPath (Join-Path $work $license)
    Assert-PlainPath $licenseFile
    [IO.File]::Copy($licenseFile.FullName, (Join-Path $site 'pymupdf-1.27.2.3.dist-info\AGPL-3.0.txt'))
}

function Assert-MicrosoftSignature([string]$path) {
    $sig = Get-AuthenticodeSignature -LiteralPath $path
    if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch '(?:^|, )O=Microsoft Corporation(?:,|$)') {
        throw "Expected valid Microsoft signature: $path ($($sig.Status))"
    }
}

function Get-ImageCrtCab([string]$work) {
    $pin = $sources.imageCrt
    $installer = Resolve-Source $pin
    Assert-MicrosoftSignature $installer

    # Do not run the redistributable installer. The reviewed, SHA-pinned WiX
    # bundle's attached CAB holds 'a4': vcRuntimeMinimum_amd64/cab1.cab.
    $outer = Join-Path $work 'vc-attached.cab'
    $reader = [IO.BinaryReader]::new([IO.File]::OpenRead($installer))
    try {
        $reader.BaseStream.Position = $pin.attachedCabOffset
        if ($reader.ReadUInt32() -ne 0x4643534d) { throw 'Missing pinned embedded CAB.' }
        $reader.BaseStream.Position = $pin.attachedCabOffset
        [IO.File]::WriteAllBytes($outer, $reader.ReadBytes($pin.attachedCabLength))
    } finally {
        $reader.Dispose()
    }
    & $expand '-F:a4' $outer $work | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Microsoft embedded CAB extraction failed.' }
    return (Join-Path $work 'a4')
}

function Install-ImageDll([string]$name, [string]$cab, [string]$target, [string]$work) {
    $member = "${name}_amd64"
    & $expand "-F:$member" $cab $work | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Microsoft runtime DLL extraction failed: $name" }
    $dll = Join-Path $work $name
    [IO.File]::Move((Join-Path $work $member), $dll)
    Assert-Hash $dll ($sources.imageCrt.dllSha256.$name)
    Assert-MicrosoftSignature $dll
    [IO.File]::Move($dll, (Join-Path $target $name))
}

function Install-Image([string]$runtime, [string]$work) {
    $magick = Resolve-Source $sources.imagemagick
    $raw = Resolve-Source $sources.libraw
    $magickDir = Join-Path $runtime 'imagemagick'
    Expand-Engine $magick $magickDir
    $crtCab = Get-ImageCrtCab $work
    Install-ImageDll 'vcomp140.dll' $crtCab $magickDir $work
    # The host only calls magick.exe for its supported raster coders.
    foreach ($name in 'compare.exe', 'composite.exe', 'conjure.exe', 'identify.exe', 'mogrify.exe', 'montage.exe', 'stream.exe') {
        $item = Get-Item -LiteralPath (Join-Path $magickDir $name)
        Assert-PlainPath $item
        [IO.File]::Delete($item.FullName)
    }
    $rawDir = Join-Path $runtime 'libraw'
    $null = [IO.Directory]::CreateDirectory($rawDir)
    $rawArchive = [IO.Compression.ZipFile]::OpenRead($raw)
    try {
        $prefix = ([IO.Path]::GetFileNameWithoutExtension($raw) -creplace '-Win64$', '') + '/'
        foreach ($relative in 'bin/dcraw_emu.exe', 'bin/libraw.dll', 'COPYRIGHT', 'LICENSE.CDDL', 'LICENSE.LGPL') {
            $entry = $rawArchive.GetEntry($prefix + $relative)
            if ($null -eq $entry) { throw "Missing LibRaw archive entry: $relative" }
            [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, (Join-Path $rawDir ([IO.Path]::GetFileName($relative))))
        }
        # Keep the full DCB/FBDD and X3F license blocks, not just the credits in COPYRIGHT.
        $notices = foreach ($relative in 'src/demosaic/dcb_demosaic.cpp', 'src/x3f/x3f_utils_patched.cpp') {
            $entry = $rawArchive.GetEntry($prefix + $relative)
            if ($null -eq $entry) { throw "Missing LibRaw notice source: $relative" }
            $reader = [IO.StreamReader]::new($entry.Open())
            try { $text = $reader.ReadToEnd() } finally { $reader.Dispose() }
            $block = [regex]::Match($text, '(?s)/\*(?:(?!\*/).)*?Redistributions in binary form(?:(?!\*/).)*?\*/')
            if (-not $block.Success) { throw "Missing LibRaw binary redistribution notice: $relative" }
            "$relative`n$($block.Value.Replace("`r`n", "`n"))"
        }
        [IO.File]::WriteAllText((Join-Path $rawDir 'NOTICE.txt'), ($notices -join "`n`n") + "`n", $utf8)
    } finally {
        $rawArchive.Dispose()
    }
    foreach ($name in 'msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll') {
        Install-ImageDll $name $crtCab $rawDir $work
    }
}

function Assert-Archive([string]$path, $expected) {
    # Windows tar writes a single-disk ZIP with no archive comment. Validate the
    # central directory methods and Unix file types as well as the paths below.
    $reader = [IO.BinaryReader]::new([IO.File]::OpenRead($path))
    try {
        $stream = $reader.BaseStream
        $end = $stream.Length - 22
        $stream.Position = $end
        if ($reader.ReadUInt32() -ne 0x06054b50 -or $reader.ReadUInt32() -ne 0 -or
            $reader.ReadUInt16() -ne $expected.Count -or $reader.ReadUInt16() -ne $expected.Count) {
            throw 'Unexpected ZIP end record.'
        }
        $centralSize = $reader.ReadUInt32()
        $centralStart = $reader.ReadUInt32()
        if ($reader.ReadUInt16() -ne 0 -or ([long]$centralStart + $centralSize) -ne $end) {
            throw 'Unexpected ZIP central directory bounds.'
        }
        $stream.Position = $centralStart
        for ($i = 0; $i -lt $expected.Count; $i++) {
            if ($reader.ReadUInt32() -ne 0x02014b50) { throw 'Invalid ZIP central directory signature.' }
            $madeBy = $reader.ReadUInt16()
            $null = $reader.ReadUInt16()
            $flags = $reader.ReadUInt16()
            $method = $reader.ReadUInt16()
            if (($flags -band 1) -or $method -notin 0, 8) { throw 'ZIP entries must be unencrypted and stored or deflated.' }
            $stream.Position += 16
            $variableLength = [int]$reader.ReadUInt16() + [int]$reader.ReadUInt16() + [int]$reader.ReadUInt16()
            $stream.Position += 4
            $mode = ($reader.ReadUInt32() -shr 16) -band 0xf000
            if (($madeBy -shr 8) -ne 3 -or $mode -notin 0x4000, 0x8000) { throw 'ZIP entries must be regular files or directories.' }
            $stream.Position += 4 + $variableLength
        }
        if ($stream.Position -ne $end) { throw 'ZIP central directory length mismatch.' }
    } finally {
        $reader.Dispose()
    }

    $zip = [IO.Compression.ZipFile]::OpenRead($path)
    try {
        if ($zip.Entries.Count -ne $expected.Count) { throw 'ZIP entry count differs from the staged tree.' }
        foreach ($entry in $zip.Entries) {
            $name = $entry.FullName
            if (-not $expected.ContainsKey($name) -or $expected[$name] -ne $entry.Length) {
                throw "Unexpected ZIP entry path or length: $name"
            }
            $null = $expected.Remove($name)
        }
    } finally {
        $zip.Dispose()
    }
}

function Build-Plugin([string]$kind) {
    $id = "$kind-converter"
    $version = $versions.$kind
    if ($version -isnot [string] -or $version -cnotmatch '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$') {
        throw "Invalid version in runtime-versions.json: $id"
    }
    $asset = "$id-$version-windows-x64.demon"
    $metadata = "$id-$version.metadata.json"
    foreach ($name in $asset, $metadata) {
        if (Test-Path -LiteralPath (Join-Path $outDir $name)) { throw "Output already exists: $name. Use a fresh output directory." }
    }
    $work = Join-Path $outDir ("build-{0}" -f [Guid]::NewGuid())
    $stage = Join-Path $work 'package'
    $runtime = Join-Path $stage 'runtime'
    $null = [IO.Directory]::CreateDirectory($runtime)
    try {
        if ($kind -eq 'document') {
            Install-Document $runtime $work
            $engines = @('libreoffice', 'pdf2docx')
            $required = @('libreoffice/program/soffice.com', 'libreoffice/program/soffice.bin', 'libreoffice/license.txt',
                'libreoffice/NOTICE', 'pdf2docx/python.exe', 'pdf2docx/python313._pth', 'pdf2docx/LICENSE.txt',
                'pdf2docx/Lib/site-packages/pymupdf-1.27.2.3.dist-info/COPYING',
                'pdf2docx/Lib/site-packages/pymupdf-1.27.2.3.dist-info/AGPL-3.0.txt')
        } else {
            Install-Image $runtime $work
            $engines = @('imagemagick', 'libraw')
            $required = @('imagemagick/magick.exe', 'imagemagick/LICENSE.txt', 'imagemagick/NOTICE.txt', 'imagemagick/vcomp140.dll',
                'libraw/dcraw_emu.exe', 'libraw/libraw.dll', 'libraw/COPYRIGHT', 'libraw/LICENSE.CDDL', 'libraw/LICENSE.LGPL',
                'libraw/NOTICE.txt',
                'libraw/msvcp140.dll', 'libraw/vcruntime140.dll', 'libraw/vcruntime140_1.dll')
        }
        $roots = @(Get-ChildItem -LiteralPath $runtime -Force | Sort-Object Name)
        if ($roots.Count -ne $engines.Count) { throw "Unexpected $kind runtime tree." }
        for ($i = 0; $i -lt $engines.Count; $i++) {
            if (-not $roots[$i].PSIsContainer -or $roots[$i].Name -cne $engines[$i]) { throw "Unexpected $kind runtime directory." }
        }
        foreach ($rel in $required) {
            if (-not [IO.File]::Exists((Join-Path $runtime $rel))) { throw "Missing required file: runtime/$rel" }
        }

        $manifest = Get-Content -LiteralPath (Join-Path $PSScriptRoot "packages\$id\1.0.0.demon") -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($kind -eq 'image') {
            $rawRoute = @($manifest.routes | Where-Object { $_.engine -ceq 'rawtherapee' })
            if ($rawRoute.Count -ne 1) { throw 'Missing baseline RAW route.' }
            $rawRoute[0].engine = 'libraw'
        }
        if ($manifest.schema -ne 1 -or $manifest.id -cne $id -or $manifest.category -cne $kind -or
            @($manifest.routes | Where-Object { $_.engine -cnotin $engines }).Count) {
            throw "Invalid baseline manifest: $id"
        }
        $manifest.version = $version
        [IO.File]::WriteAllText((Join-Path $stage 'plugin.json'), ($manifest | ConvertTo-Json -Depth 12) + "`n", $utf8)
        $noticeParts = $notice -split '(?m)^\[\[(?:document|image)\]\]\r?$'
        if ($noticeParts.Count -ne 3) { throw 'Malformed THIRD-PARTY.txt template.' }
        $noticeIndex = if ($kind -eq 'document') { 1 } else { 2 }
        [IO.File]::WriteAllText((Join-Path $stage 'THIRD-PARTY.txt'), $noticeParts[0].TrimEnd() + "`n`n" + $noticeParts[$noticeIndex].Trim() + "`n", $utf8)

        $expected = [Collections.Generic.Dictionary[string,long]]::new([StringComparer]::Ordinal)
        [long]$expandedSize = 0
        foreach ($item in (Get-PlainTree ([IO.DirectoryInfo]::new($stage)))) {
            $relative = $item.FullName.Substring($stage.Length + 1).Replace('\', '/')
            if ($utf8.GetByteCount($relative) -gt 240) { throw "Archive path exceeds 240 UTF-8 bytes: $relative" }
            if ($item -is [IO.DirectoryInfo]) { $expected.Add("$relative/", 0) }
            else {
                $expected.Add($relative, $item.Length)
                $expandedSize += $item.Length
            }
        }
        if ($expected.Count -gt 65535 -or $expandedSize -gt 4GB) { throw 'Staged tree exceeds host extraction limits.' }
        $archive = Join-Path $work $asset
        if ($kind -eq 'document') {
            $members = Join-Path $work 'archive-members.txt'
            [IO.File]::WriteAllLines($members, [string[]]@($expected.Keys), $utf8)
            # Use the pinned embedded Python instead of installing another build tool.
            & (Join-Path $runtime 'pdf2docx\python.exe') -I -B (Join-Path $PSScriptRoot 'pack-document.py') $stage $members $archive
            if ($LASTEXITCODE -ne 0) { throw "Document TAR.XZ creation failed: $asset" }
        } else {
            # Explicit roots prevent './' prefixes and staging paths from leaking.
            & $tar -c -f $archive --format zip --options 'zip:compression=deflate,zip:compression-level=9' -C $stage plugin.json THIRD-PARTY.txt runtime
            if ($LASTEXITCODE -ne 0) { throw "Windows tar ZIP creation failed: $asset" }
            Assert-Archive $archive $expected
        }
        $budget = if ($kind -eq 'document') { 285MB } else { 30MB }
        if ([IO.FileInfo]::new($archive).Length -gt $budget) { throw "$kind plugin exceeds its download budget of $($budget / 1MB) MiB." }
        $runtimeAsset = [ordered]@{
            size = [IO.FileInfo]::new($archive).Length
            sha256 = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant()
        }
        if ($kind -eq 'document') { $runtimeAsset['format'] = 'tar.xz' }
        $manifest.schema = 2
        $manifest | Add-Member -NotePropertyName runtime -NotePropertyValue $runtimeAsset
        $json = ($manifest | ConvertTo-Json -Depth 12).Replace("`r`n", "`n")
        $metadataFile = Join-Path $work $metadata
        [IO.File]::WriteAllText($metadataFile, $json + "`n", $utf8)
        [IO.File]::Move($archive, (Join-Path $outDir $asset))
        [IO.File]::Move($metadataFile, (Join-Path $outDir $metadata))
        Write-Host "$id-v$version  $asset  $($manifest.runtime.size)  $($manifest.runtime.sha256)"
    } finally {
        Remove-Item -LiteralPath $work -Recurse -Force
    }
}

$cache = New-PlainDirectory $CachePath
$outDir = New-PlainDirectory $OutputPath
if ($Category -in 'all', 'image') { Build-Plugin 'image' }
if ($Category -in 'all', 'document') { Build-Plugin 'document' }
