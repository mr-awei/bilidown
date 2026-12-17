param(
  [string]$OutDir = (Join-Path $PSScriptRoot '..\build')
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$OutDir = [System.IO.Path]::GetFullPath($OutDir)
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$TmpDir = Join-Path $OutDir '.icon-tmp'
New-Item -ItemType Directory -Force -Path $TmpDir | Out-Null

function New-RoundedIconPng {
  param([int]$Size, [string]$Path)

  $bmp = New-Object System.Drawing.Bitmap($Size, $Size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  try {
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
    $g.Clear([System.Drawing.Color]::Transparent)

    $radius = [Math]::Max(2, [int]($Size * 0.224))
    $diameter = $radius * 2
    $bg = New-Object System.Drawing.Drawing2D.GraphicsPath
    try {
      $bg.AddArc(0, 0, $diameter, $diameter, 180, 90)
      $bg.AddArc($Size - $diameter, 0, $diameter, $diameter, 270, 90)
      $bg.AddArc($Size - $diameter, $Size - $diameter, $diameter, $diameter, 0, 90)
      $bg.AddArc(0, $Size - $diameter, $diameter, $diameter, 90, 90)
      $bg.CloseFigure()
      $g.FillPath([System.Drawing.Brushes]::Black, $bg)
    } finally { $bg.Dispose() }

    try { $family = New-Object System.Drawing.FontFamily('Segoe UI Black') }
    catch { $family = [System.Drawing.FontFamily]::GenericFamily }

    $format = [System.Drawing.StringFormat]::GenericTypographic
    $format.Alignment = [System.Drawing.StringAlignment]::Center
    $format.LineAlignment = [System.Drawing.StringAlignment]::Center
    $format.FormatFlags = $format.FormatFlags -bor [System.Drawing.StringFormatFlags]::NoClip

    $emSize = $Size * 0.36
    $font = New-Object System.Drawing.Font($family, $emSize, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
    try {
      $measured = $g.MeasureString('BIDY', $font, $Size * 2, $format)
      if ($measured.Width -gt 0) {
        $emSize = $emSize * ($Size * 0.76) / $measured.Width
        $font.Dispose()
        $font = New-Object System.Drawing.Font($family, $emSize, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
      }
      $rect = [System.Drawing.RectangleF]::new(0, [single](-$Size * 0.025), [single]$Size, [single]$Size)
      $g.DrawString('BIDY', $font, [System.Drawing.Brushes]::White, $rect, $format)
    } finally {
      $font.Dispose()
      $format.Dispose()
      if ($family) { $family.Dispose() }
    }

    $bmp.Save($Path, [System.Drawing.Imaging.ImageFormat]::Png)
  } finally {
    $g.Dispose()
    $bmp.Dispose()
  }
}

$sizes = @(16, 24, 32, 48, 64, 128, 256)
$pngPaths = @{}
foreach ($size in $sizes) {
  $p = Join-Path $TmpDir "$size.png"
  New-RoundedIconPng -Size $size -Path $p
  $pngPaths[$size] = $p
}

$masterPath = Join-Path $OutDir 'icon.png'
New-RoundedIconPng -Size 1024 -Path $masterPath

$icoPath = Join-Path $OutDir 'icon.ico'
$fs = [System.IO.File]::Create($icoPath)
try {
  $bw = New-Object System.IO.BinaryWriter($fs)
  try {
    $bw.Write([UInt16]0)
    $bw.Write([UInt16]1)
    $bw.Write([UInt16]$sizes.Count)

    $offset = 6 + 16 * $sizes.Count
    $images = @()
    foreach ($size in $sizes) {
      $data = [System.IO.File]::ReadAllBytes($pngPaths[$size])
      $images += [pscustomobject]@{ Size = $size; Data = $data }
      $bw.Write([Byte]($(if ($size -ge 256) { 0 } else { $size })))
      $bw.Write([Byte]($(if ($size -ge 256) { 0 } else { $size })))
      $bw.Write([Byte]0)
      $bw.Write([Byte]0)
      $bw.Write([UInt16]1)
      $bw.Write([UInt16]32)
      $bw.Write([UInt32]$data.Length)
      $bw.Write([UInt32]$offset)
      $offset += $data.Length
    }
    foreach ($image in $images) { $bw.Write($image.Data) }
  } finally { $bw.Dispose() }
} finally { $fs.Dispose() }

Remove-Item -LiteralPath $TmpDir -Recurse -Force
Write-Host "Generated $masterPath and $icoPath"
