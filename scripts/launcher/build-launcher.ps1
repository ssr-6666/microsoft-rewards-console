param(
    [string]$OutputExe = ''
)

$ErrorActionPreference = 'Stop'
$LauncherDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ProjectRoot = Split-Path -Parent (Split-Path -Parent $LauncherDir)
if (-not $OutputExe) {
    $OutputExe = Join-Path $ProjectRoot 'MicrosoftRewards助手.exe'
}

$IconPath = Join-Path $LauncherDir 'app.ico'
$SourcePath = Join-Path $LauncherDir 'MicrosoftRewardsLauncher.cs'

Add-Type -AssemblyName System.Drawing

function New-AppIcon([string]$Path) {
    $sizes = @(256, 64, 48, 32, 16)
    $pngBlobs = New-Object System.Collections.Generic.List[byte[]]

    foreach ($sz in $sizes) {
        $bmp = New-Object System.Drawing.Bitmap($sz, $sz, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
        $g = [System.Drawing.Graphics]::FromImage($bmp)
        $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
        $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
        $g.Clear([System.Drawing.Color]::Transparent)

        $pad = [float]([Math]::Max(1, [Math]::Round($sz * 0.06)))
        $rect = New-Object System.Drawing.RectangleF($pad, $pad, ($sz - $pad * 2), ($sz - $pad * 2))
        $radius = [float]([Math]::Max(3, [Math]::Round($sz * 0.24)))

        $gp = New-Object System.Drawing.Drawing2D.GraphicsPath
        $d = $radius * 2
        $gp.AddArc($rect.X, $rect.Y, $d, $d, 180, 90)
        $gp.AddArc($rect.Right - $d, $rect.Y, $d, $d, 270, 90)
        $gp.AddArc($rect.Right - $d, $rect.Bottom - $d, $d, $d, 0, 90)
        $gp.AddArc($rect.X, $rect.Bottom - $d, $d, $d, 90, 90)
        $gp.CloseFigure()

        $brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
            $rect,
            [System.Drawing.Color]::FromArgb(255, 37, 99, 235),
            [System.Drawing.Color]::FromArgb(255, 14, 165, 233),
            45.0
        )
        $g.FillPath($brush, $gp)

        $fontSize = [float]([Math]::Max(6, $sz * 0.37))
        $font = New-Object System.Drawing.Font('Segoe UI', $fontSize, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
        $sf = New-Object System.Drawing.StringFormat
        $sf.Alignment = [System.Drawing.StringAlignment]::Center
        $sf.LineAlignment = [System.Drawing.StringAlignment]::Center
        $g.DrawString('MR', $font, [System.Drawing.Brushes]::White, $rect, $sf)

        $ms = New-Object System.IO.MemoryStream
        $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
        $pngBlobs.Add($ms.ToArray())

        $ms.Dispose(); $sf.Dispose(); $font.Dispose(); $brush.Dispose(); $gp.Dispose(); $g.Dispose(); $bmp.Dispose()
    }

    $fs = [System.IO.File]::Create($Path)
    $bw = New-Object System.IO.BinaryWriter($fs)
    try {
        $bw.Write([UInt16]0)
        $bw.Write([UInt16]1)
        $bw.Write([UInt16]$sizes.Count)

        $offset = 6 + (16 * $sizes.Count)
        for ($i = 0; $i -lt $sizes.Count; $i++) {
            $sz = $sizes[$i]
            $blob = $pngBlobs[$i]
            $bw.Write([byte]($(if ($sz -ge 256) { 0 } else { $sz })))
            $bw.Write([byte]($(if ($sz -ge 256) { 0 } else { $sz })))
            $bw.Write([byte]0)
            $bw.Write([byte]0)
            $bw.Write([UInt16]1)
            $bw.Write([UInt16]32)
            $bw.Write([UInt32]$blob.Length)
            $bw.Write([UInt32]$offset)
            $offset += $blob.Length
        }
        for ($i = 0; $i -lt $pngBlobs.Count; $i++) {
            $bw.Write($pngBlobs[$i])
        }
    } finally {
        $bw.Dispose()
        $fs.Dispose()
    }
}

New-AppIcon -Path $IconPath

$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) {
    $csc32 = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe'
    if (Test-Path $csc32) {
        $csc = $csc32
    }
}
if (-not (Test-Path $csc)) {
    throw "C# compiler not found: $csc"
}

& $csc /nologo /optimize+ /codepage:65001 /target:winexe "/win32icon:$IconPath" "/out:$OutputExe" /r:System.Windows.Forms.dll /r:System.dll "$SourcePath"
if ($LASTEXITCODE -ne 0) {
    throw "csc.exe failed with exit code $LASTEXITCODE"
}

$info = Get-Item $OutputExe
Write-Output "BUILT_EXE=$($info.FullName) SIZE_KB=$([math]::Round($info.Length / 1KB, 1))"
