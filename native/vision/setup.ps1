param(
    [ValidateSet('directml', 'cpu')] [string] $Runtime = 'directml',
    [string] $CxxCompiler,
    [string] $Ninja,
    [string] $AssetCache = (Join-Path $PSScriptRoot '.local/downloads'),
    [switch] $NoProxy
)

$ErrorActionPreference = 'Stop'
$state = Join-Path $PSScriptRoot '.local'
$models = Join-Path $state 'models'
$bin = Join-Path $state "bin-$Runtime"
New-Item -ItemType Directory -Force -Path $AssetCache, $models, $bin | Out-Null

function Get-Asset([string] $Name, [string] $Uri, [string] $Sha256) {
    $file = Join-Path $AssetCache $Name
    if ((Test-Path -LiteralPath $file -PathType Leaf) -and (Get-FileHash -LiteralPath $file).Hash -eq $Sha256) { return $file }
    $temporary = "$file.part"
    $curlArgs = @('--fail', '--silent', '--show-error', '--location', '--retry', '2', '--max-time', '240', '--output', $temporary, $Uri)
    if ($NoProxy) { $curlArgs = @('--noproxy', '*') + $curlArgs }
    & curl.exe @curlArgs
    if ($LASTEXITCODE -ne 0 -or (Get-FileHash -LiteralPath $temporary).Hash -ne $Sha256) { throw "Download or SHA-256 check failed: $Name" }
    Move-Item -LiteralPath $temporary -Destination $file -Force
    return $file
}

function Expand-Asset([string] $File, [string] $Target) {
    New-Item -ItemType Directory -Force -Path $Target | Out-Null
    # 明确使用 Windows 自带 bsdtar，避免 PATH 里的 GNU tar 把 D: 当成远程主机
    $tar = Join-Path $env:SystemRoot 'System32/tar.exe'
    if (!(Test-Path -LiteralPath $tar)) { $tar = 'tar.exe' }
    & $tar -xf $File -C $Target
    if ($LASTEXITCODE -ne 0) { throw "Cannot extract: $File" }
}

$json = Get-Asset 'json.hpp' 'https://raw.githubusercontent.com/nlohmann/json/v3.11.3/single_include/nlohmann/json.hpp' '9BEA4C8066EF4A1C206B2BE5A36302F8926F7FDC6087AF5D20B417D0CF103EA6'
$model = Get-Asset 'ch_PP-OCRv4_rec_infer.onnx' 'https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.4.0/onnx/PP-OCRv4/rec/ch_PP-OCRv4_rec_infer.onnx' '48FC40F24F6D2A207A2B1091D3437EB3CC3EB6B676DC3EF9C37384005483683B'
$dict = Get-Asset 'ppocr_keys_v1.txt' 'https://raw.githubusercontent.com/PaddlePaddle/PaddleOCR/24f06d1a1b018d90c3c16bf49e966f988f55d98d/ppocr/utils/ppocr_keys_v1.txt' 'A1C84D9BDB9AB29043C58896224D32941783EB821629618416DCB08F12886492'
Copy-Item -LiteralPath $model, $dict -Destination $models -Force

if ($Runtime -eq 'directml') {
    $ort = Get-Asset 'dml.zip' 'https://api.nuget.org/v3-flatcontainer/microsoft.ml.onnxruntime.directml/1.22.0/microsoft.ml.onnxruntime.directml.1.22.0.nupkg' '29F9872D786236B79AA83F94482F3A17C14297E4833768D6D0ED4883EE732E60'
    $dml = Get-Asset 'directml.zip' 'https://api.nuget.org/v3-flatcontainer/microsoft.ai.directml/1.15.4/microsoft.ai.directml.1.15.4.nupkg' '4E7CB7DDCE8CF837A7A75DC029209B520CA0101470FCDF275C1F49736A3615B9'
    $ortRoot = Join-Path $state 'ort-dml'
    $dmlRoot = Join-Path $state 'directml'
    Expand-Asset $ort $ortRoot
    Expand-Asset $dml $dmlRoot
    $ortInclude = Join-Path $ortRoot 'build/native/include'
    $ortLib = Join-Path $ortRoot 'runtimes/win-x64/native'
    Copy-Item -LiteralPath (Join-Path $dmlRoot 'bin/x64-win/DirectML.dll') -Destination $bin -Force
} else {
    $ort = Get-Asset 'ort.zip' 'https://github.com/microsoft/onnxruntime/releases/download/v1.22.0/onnxruntime-win-x64-1.22.0.zip' '174C616EFC0271194488642A72F1A514E01487DA4DFE84C49296D66E40EBE0DA'
    Expand-Asset $ort $state
    $ortRoot = Join-Path $state 'onnxruntime-win-x64-1.22.0'
    $ortInclude = Join-Path $ortRoot 'include'
    $ortLib = Join-Path $ortRoot 'lib'
}

$build = Join-Path $state "build-native-$Runtime"
$config = @('-S', $PSScriptRoot, '-B', $build, "-DORT_INCLUDE_DIR=$ortInclude",
    "-DJSON_INCLUDE_DIR=$(Split-Path -Parent $json)", '-DCMAKE_BUILD_TYPE=Release')
if ($Ninja) { $config += @('-G', 'Ninja', "-DCMAKE_MAKE_PROGRAM=$Ninja") }
else { $config += @('-A', 'x64') }
if ($CxxCompiler) { $config += "-DCMAKE_CXX_COMPILER=$CxxCompiler" }
& cmake @config
if ($LASTEXITCODE -ne 0) { throw 'CMake configure failed' }
& cmake --build $build --config Release
if ($LASTEXITCODE -ne 0) { throw 'CMake build failed' }

$exe = Join-Path $build 'Release/tft-vision.exe'
if (!(Test-Path -LiteralPath $exe)) { $exe = Join-Path $build 'tft-vision.exe' }
Copy-Item -LiteralPath $exe -Destination $bin -Force

$boardExe = Join-Path $build 'Release/board-pilot.exe'
if (!(Test-Path -LiteralPath $boardExe)) { $boardExe = Join-Path $build 'board-pilot.exe' }
if (Test-Path -LiteralPath $boardExe) {
    Copy-Item -LiteralPath $boardExe -Destination $bin -Force
    $boardDir = Join-Path $state 'board'
    New-Item -ItemType Directory -Force -Path $boardDir | Out-Null
    Copy-Item -LiteralPath $boardExe -Destination $boardDir -Force
    Copy-Item -Path (Join-Path $ortLib '*.dll') -Destination $boardDir -Force
} else { Write-Warning 'board-pilot.exe not built; run setup-board-detector.ps1' }

$fullStateExe = Join-Path $build 'Release/full-state.exe'
if (!(Test-Path -LiteralPath $fullStateExe)) { $fullStateExe = Join-Path $build 'full-state.exe' }
if (Test-Path -LiteralPath $fullStateExe) {
    Copy-Item -LiteralPath $fullStateExe -Destination $bin -Force
    $boardDir = Join-Path $state 'board'
    New-Item -ItemType Directory -Force -Path $boardDir | Out-Null
    Copy-Item -LiteralPath $fullStateExe -Destination $boardDir -Force
} else { Write-Warning 'full-state.exe not built; run setup-board-detector.ps1' }

Copy-Item -Path (Join-Path $ortLib '*.dll') -Destination $bin -Force
Set-Content -LiteralPath (Join-Path $state 'selected-runtime.txt') -Encoding ascii -Value $Runtime -NoNewline
Write-Host "Engine: $(Join-Path $bin 'tft-vision.exe')"
Write-Host "Models: $models"
