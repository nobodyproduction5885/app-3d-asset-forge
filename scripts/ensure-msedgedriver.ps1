$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

if ($env:OS -ne 'Windows_NT') {
    throw 'Microsoft Edge WebDriver bootstrap is Windows-only.'
}

function Get-InstalledRuntimeVersion {
    $rootGroups = @(
        @(
            (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\EdgeWebView\Application'),
            (Join-Path $env:ProgramFiles 'Microsoft\EdgeWebView\Application')
        ),
        @(
            (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application'),
            (Join-Path $env:ProgramFiles 'Microsoft\Edge\Application')
        )
    )

    foreach ($roots in $rootGroups) {
        $versions = foreach ($root in ($roots | Where-Object { $_ -and (Test-Path -LiteralPath $_) })) {
            Get-ChildItem -LiteralPath $root -Directory -ErrorAction SilentlyContinue |
                Where-Object { $_.Name -match '^\d+\.\d+\.\d+\.\d+$' } |
                ForEach-Object {
                    try {
                        [pscustomobject]@{
                            Version = [version]$_.Name
                            Text = $_.Name
                            Root = $root
                        }
                    } catch {}
                }
        }
        $best = $versions | Sort-Object Version -Descending | Select-Object -First 1
        if ($best) { return $best }
    }

    throw 'Could not find an installed Microsoft Edge WebView2 Runtime or Microsoft Edge version.'
}

function Assert-ChildPath {
    param(
        [Parameter(Mandatory)][string]$Parent,
        [Parameter(Mandatory)][string]$Child
    )
    $parentFull = [IO.Path]::GetFullPath($Parent).TrimEnd('\') + '\'
    $childFull = [IO.Path]::GetFullPath($Child)
    if (-not $childFull.StartsWith($parentFull, [StringComparison]::OrdinalIgnoreCase)) {
        throw "Path escapes the owned driver cache: $childFull"
    }
}

function Test-WindowsAuthenticodeTrust {
    param([Parameter(Mandatory)][string]$Path)

    if (-not ('Nobodyworld.WinTrust' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

namespace Nobodyworld {
    public static class WinTrust {
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct WINTRUST_FILE_INFO {
            public UInt32 cbStruct;
            [MarshalAs(UnmanagedType.LPWStr)]
            public string pcwszFilePath;
            public IntPtr hFile;
            public IntPtr pgKnownSubject;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct WINTRUST_DATA {
            public UInt32 cbStruct;
            public IntPtr pPolicyCallbackData;
            public IntPtr pSIPClientData;
            public UInt32 dwUIChoice;
            public UInt32 fdwRevocationChecks;
            public UInt32 dwUnionChoice;
            public IntPtr pFile;
            public UInt32 dwStateAction;
            public IntPtr hWVTStateData;
            public IntPtr pwszURLReference;
            public UInt32 dwProvFlags;
            public UInt32 dwUIContext;
            public IntPtr pSignatureSettings;
        }

        [DllImport("wintrust.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
        private static extern Int32 WinVerifyTrust(
            IntPtr hwnd,
            ref Guid pgActionID,
            ref WINTRUST_DATA pWVTData
        );

        public static int VerifyFile(string filePath) {
            WINTRUST_FILE_INFO fileInfo = new WINTRUST_FILE_INFO {
                cbStruct = (UInt32)Marshal.SizeOf(typeof(WINTRUST_FILE_INFO)),
                pcwszFilePath = filePath,
                hFile = IntPtr.Zero,
                pgKnownSubject = IntPtr.Zero
            };

            IntPtr fileInfoPtr = Marshal.AllocCoTaskMem(Marshal.SizeOf(typeof(WINTRUST_FILE_INFO)));
            try {
                Marshal.StructureToPtr(fileInfo, fileInfoPtr, false);
                WINTRUST_DATA trustData = new WINTRUST_DATA {
                    cbStruct = (UInt32)Marshal.SizeOf(typeof(WINTRUST_DATA)),
                    pPolicyCallbackData = IntPtr.Zero,
                    pSIPClientData = IntPtr.Zero,
                    dwUIChoice = 2,
                    fdwRevocationChecks = 0,
                    dwUnionChoice = 1,
                    pFile = fileInfoPtr,
                    dwStateAction = 0,
                    hWVTStateData = IntPtr.Zero,
                    pwszURLReference = IntPtr.Zero,
                    dwProvFlags = 0,
                    dwUIContext = 0,
                    pSignatureSettings = IntPtr.Zero
                };

                Guid action = new Guid("00AAC56B-CD44-11d0-8CC2-00C04FC295EE");
                return WinVerifyTrust(new IntPtr(-1), ref action, ref trustData);
            }
            finally {
                Marshal.FreeCoTaskMem(fileInfoPtr);
            }
        }
    }
}
'@
    }

    $status = [Nobodyworld.WinTrust]::VerifyFile([IO.Path]::GetFullPath($Path))
    if ($status -ne 0) {
        throw ('Windows Authenticode trust verification failed with status 0x{0:X8}.' -f ([uint32]$status))
    }

    $baseCert = [Security.Cryptography.X509Certificates.X509Certificate]::CreateFromSignedFile([IO.Path]::GetFullPath($Path))
    $cert = [Security.Cryptography.X509Certificates.X509Certificate2]::new($baseCert)
    try {
        if ($cert.Subject -notmatch 'Microsoft') {
            throw "Trusted driver signer is not Microsoft: $($cert.Subject)"
        }
        return $cert.Subject
    }
    finally {
        $cert.Dispose()
        $baseCert.Dispose()
    }
}

$runtime = Get-InstalledRuntimeVersion
$ownedCacheBase = Join-Path $env:LOCALAPPDATA 'Nobodyworld\AssetForge\drivers'
$defaultCacheRoot = Join-Path $ownedCacheBase 'msedgedriver'
$cacheRoot = if ($env:ASSET_FORGE_DRIVER_CACHE) {
    [IO.Path]::GetFullPath($env:ASSET_FORGE_DRIVER_CACHE)
} else {
    $defaultCacheRoot
}
Assert-ChildPath -Parent $ownedCacheBase -Child $cacheRoot

$targetDir = Join-Path $cacheRoot $runtime.Text
Assert-ChildPath -Parent $cacheRoot -Child $targetDir
$driverPath = Join-Path $targetDir 'msedgedriver.exe'

if (Test-Path -LiteralPath $driverPath) {
    $existing = & $driverPath --version
    if ($LASTEXITCODE -eq 0 -and $existing -match [regex]::Escape($runtime.Text)) {
        $signer = Test-WindowsAuthenticodeTrust -Path $driverPath
        Write-Host "Microsoft Edge WebDriver already matches runtime $($runtime.Text)."
        Write-Host "SIGNER=$signer"
        Write-Host "DRIVER=$driverPath"
        exit 0
    }
    throw "A cached EdgeDriver already exists but does not exactly match runtime $($runtime.Text). Refusing to delete or overwrite it: $driverPath"
}

New-Item -ItemType Directory -Path $targetDir -Force | Out-Null
$tempRoot = Join-Path ([IO.Path]::GetTempPath()) ("asset-forge-edgedriver-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tempRoot -Force | Out-Null

try {
    $zipPath = Join-Path $tempRoot 'edgedriver_win64.zip'
    $download = "https://msedgedriver.microsoft.com/$($runtime.Text)/edgedriver_win64.zip"
    Write-Host "Detected runtime: $($runtime.Text)"
    Write-Host "Runtime source: $($runtime.Root)"
    Write-Host "Downloading matching Microsoft Edge WebDriver..."

    Invoke-WebRequest -Uri $download -OutFile $zipPath -UseBasicParsing
    Expand-Archive -LiteralPath $zipPath -DestinationPath $tempRoot -Force

    $downloadedDriver = Get-ChildItem -LiteralPath $tempRoot -Filter 'msedgedriver.exe' -Recurse |
        Select-Object -First 1
    if (-not $downloadedDriver) {
        throw 'Downloaded EdgeDriver archive did not contain msedgedriver.exe.'
    }

    $signer = Test-WindowsAuthenticodeTrust -Path $downloadedDriver.FullName

    $reported = & $downloadedDriver.FullName --version
    if ($LASTEXITCODE -ne 0 -or $reported -notmatch [regex]::Escape($runtime.Text)) {
        throw "Downloaded EdgeDriver does not report the exact runtime version $($runtime.Text). Reported: $reported"
    }

    Copy-Item -LiteralPath $downloadedDriver.FullName -Destination $driverPath
    $installed = & $driverPath --version
    if ($LASTEXITCODE -ne 0 -or $installed -notmatch [regex]::Escape($runtime.Text)) {
        throw "Installed EdgeDriver does not report the expected runtime version $($runtime.Text). Reported: $installed"
    }

    Write-Host "Installed matching Microsoft Edge WebDriver."
    Write-Host "SIGNER=$signer"
    Write-Host "DRIVER=$driverPath"
} finally {
    Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction SilentlyContinue
}
