param(
  [string]$Source = (Join-Path $PSScriptRoot '..\assets\icon-source.png'),
  [string]$OutDir = (Join-Path $PSScriptRoot '..\build')
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$OutDir = [System.IO.Path]::GetFullPath($OutDir)
$Source = [System.IO.Path]::GetFullPath($Source)
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$TmpDir = Join-Path $OutDir '.icon-tmp'
New-Item -ItemType Directory -Force -Path $TmpDir | Out-Null
$src = [System.Drawing.Image]::FromFile($Source)
$side = [Math]::Min($src.Width - 144, $src.Height - 144)
$crop = [System.Drawing.Rectangle]::new(72, 72, $side, $side)

function New-IconPng {
  param([int]$Size, [string]$Path)
  $bmp = New-Object System.Drawing.Bitmap($Size, $Size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  try {
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.Clear([System.Drawing.Color]::Transparent)
    $radius = [Math]::Max(2, [int]($Size * 0.224))
    $d = $radius * 2
    $clip = New-Object System.Drawing.Drawing2D.GraphicsPath
    try {
      $clip.AddArc(0, 0, $d, $d, 180, 90)
      $clip.AddArc($Size - $d, 0, $d, $d, 270, 90)
      $clip.AddArc($Size - $d, $Size - $d, $d, $d, 0, 90)
      $clip.AddArc(0, $Size - $d, $d, $d, 90, 90)
      $clip.CloseFigure()
      $g.SetClip($clip)
      $dest = [System.Drawing.Rectangle]::new(0, 0, $Size, $Size)
      $g.DrawImage($src, $dest, $crop, [System.Drawing.GraphicsUnit]::Pixel)
    } finally { $clip.Dispose() }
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
  New-IconPng -Size $size -Path $p
  $pngPaths[$size] = $p
}
$masterPath = Join-Path $OutDir 'icon.png'
New-IconPng -Size 1024 -Path $masterPath

$icoPath = Join-Path $OutDir 'icon.ico'
$fs = [System.IO.File]::Create($icoPath)
try {
  $bw = New-Object System.IO.BinaryWriter($fs)
  try {
    $bw.Write([UInt16]0); $bw.Write([UInt16]1); $bw.Write([UInt16]$sizes.Count)
    $offset = 6 + 16 * $sizes.Count
    $images = @()
    foreach ($size in $sizes) {
      $data = [System.IO.File]::ReadAllBytes($pngPaths[$size])
      $images += [pscustomobject]@{ Size = $size; Data = $data }
      $bw.Write([Byte]($(if ($size -ge 256) { 0 } else { $size })))
      $bw.Write([Byte]($(if ($size -ge 256) { 0 } else { $size })))
      $bw.Write([Byte]0); $bw.Write([Byte]0)
      $bw.Write([UInt16]1); $bw.Write([UInt16]32)
      $bw.Write([UInt32]$data.Length); $bw.Write([UInt32]$offset)
      $offset += $data.Length
    }
    foreach ($image in $images) { $bw.Write($image.Data) }
  } finally { $bw.Dispose() }
} finally { $fs.Dispose() }
$src.Dispose()
Remove-Item -LiteralPath $TmpDir -Recurse -Force
Write-Host "Generated $masterPath and $icoPath"