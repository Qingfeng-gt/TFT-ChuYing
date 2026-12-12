<#
.SYNOPSIS
    编译并安装棋盘 / 备战席棋子占位检测器。

.DESCRIPTION
    源码已合并到主工程：
      native/vision/board_pilot.cpp
      native/vision/board/geometry.json
      native/vision/board/model/friendly-unit.onnx

    本脚本构建 board-pilot.exe 和 full-state.exe，并复制到 native/vision/.local/board/，
    不改动 tft-vision.exe。ONNX Runtime 头和 DLL 来自 native/vision/setup.ps1 准备好的 .local。
#>
param(
    [ValidateSet('cpu', 'directml')] [string] $Runtime = 'cpu',
    [string] $Compiler,
    [string] $Ninja
)
$ErrorActionPreference = 'Stop'

$source = $PSScriptRoot
$state = Join-Path $source '.local'
$target = Join-Path $state 'board'
$build = Join-Path $state 'build-board'
$json = Join-Path $state 'downloads'
if (!(Test-Path -LiteralPath (Join-Path $json 'json.hpp'))) { throw '缺少 .local/downloads/json.hpp，请先运行 native/vision/setup.ps1' }

$ort = Join-Path $state 'onnxruntime-win-x64-1.22.0'
if (!(Test-Path -LiteralPath (Join-Path $ort 'include/onnxruntime_cxx_api.h'))) {
    $ort = Join-Path $state 'ort-dml'
}
$ortInclude = Join-Path $ort 'include'
if (!(Test-Path -LiteralPath (Join-Path $ortInclude 'onnxruntime_cxx_api.h'))) {
    $ortInclude = Join-Path $state 'ort-dml/build/native/include'
}
if (!(Test-Path -LiteralPath (Join-Path $ortInclude 'onnxruntime_cxx_api.h'))) { throw '找不到 ONNX Runtime 头文件，请先运行 native/vision/setup.ps1' }

$runtimeBin = Join-Path $state "bin-$Runtime"
if (!(Test-Path -LiteralPath (Join-Path $runtimeBin 'onnxruntime.dll'))) {
    $runtimeBin = Join-Path $state 'bin-cpu'
}
if (!(Test-Path -LiteralPath (Join-Path $runtimeBin 'onnxruntime.dll'))) { throw "找不到 onnxruntime.dll，请先运行 native/vision/setup.ps1 -Runtime $Runtime" }

function Read-CacheValue([string] $Pattern) {
    foreach ($name in @("build-native-$Runtime", "build-$Runtime", 'build-board')) {
        $cache = Join-Path $state "$name/CMakeCache.txt"
        if (Test-Path -LiteralPath $cache) {
            $line = Select-String -LiteralPath $cache -Pattern $Pattern | Select-Object -First 1
            if ($line) { return ($line.Line -split '=', 2)[1] }
        }
    }
    return $null
}

if (-not $Compiler) { $Compiler = Read-CacheValue '^CMAKE_CXX_COMPILER:.*=' }
if (-not $Ninja) { $Ninja = Read-CacheValue '^CMAKE_MAKE_PROGRAM:.*=' }

$config = @('-S', $source, '-B', $build, '-DCMAKE_BUILD_TYPE=Release',
    "-DORT_INCLUDE_DIR=$ortInclude", "-DJSON_INCLUDE_DIR=$json")
if ($Ninja) { $config += @('-G', 'Ninja', "-DCMAKE_MAKE_PROGRAM=$Ninja") } else { $config += @('-A', 'x64') }
if ($Compiler) { $config += "-DCMAKE_CXX_COMPILER=$Compiler" }

& cmake @config
if ($LASTEXITCODE -ne 0) { throw 'CMake configure failed' }
& cmake --build $build --config Release --target board-pilot full-state
if ($LASTEXITCODE -ne 0) { throw 'CMake build failed' }

$exe = Join-Path $build 'Release/board-pilot.exe'
if (!(Test-Path -LiteralPath $exe)) { $exe = Join-Path $build 'board-pilot.exe' }
if (!(Test-Path -LiteralPath $exe)) { throw '没有找到 board-pilot.exe' }
$fullStateExe = Join-Path $build 'Release/full-state.exe'
if (!(Test-Path -LiteralPath $fullStateExe)) { $fullStateExe = Join-Path $build 'full-state.exe' }

$null = New-Item -ItemType Directory -Force -Path $target
Copy-Item -LiteralPath $exe -Destination $target -Force
if (Test-Path -LiteralPath $fullStateExe) { Copy-Item -LiteralPath $fullStateExe -Destination $target -Force }
Copy-Item -Path (Join-Path $runtimeBin 'onnxruntime*.dll') -Destination $target -Force
# 同时更新原生识别所在目录，避免应用优先读到旧构建
Copy-Item -LiteralPath $exe -Destination $runtimeBin -Force
if (Test-Path -LiteralPath $fullStateExe) { Copy-Item -LiteralPath $fullStateExe -Destination $runtimeBin -Force }
Write-Host "board-pilot: $(Join-Path $target 'board-pilot.exe')"
Write-Host "full-state:  $(Join-Path $target 'full-state.exe')"
Write-Host "model:      $(Join-Path $source 'board/model/friendly-unit.onnx')"
Write-Host "geometry:   $(Join-Path $source 'board/geometry.json')"
