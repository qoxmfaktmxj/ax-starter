param([Parameter(Mandatory=$true)][string]$ImagePath, [string]$Language = 'ko')
# 로컬 테스트 창의 PNG만 Windows 내장 OCR로 읽는다.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$storage = [Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime]
$streamType = [Windows.Storage.Streams.IRandomAccessStreamWithContentType, Windows.Storage.Streams, ContentType=WindowsRuntime]
$decoderType = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
$bitmapType = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
$ocrType = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
$resultType = [Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType=WindowsRuntime]
$langType = [Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime]
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.IsGenericMethodDefinition -and $_.GetParameters().Count -eq 1 -and $_.GetGenericArguments().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
} | Select-Object -First 1
function Wait-WinRt($op, [Type]$returnType) {
    $task = $asTask.MakeGenericMethod($returnType).Invoke($null, @($op))
    $task.Wait()
    return $task.Result
}
$path = (Resolve-Path -LiteralPath $ImagePath).Path
$file = Wait-WinRt ($storage::GetFileFromPathAsync($path)) $storage
$stream = Wait-WinRt ($file.OpenReadAsync()) $streamType
try {
    $decoder = Wait-WinRt ($decoderType::CreateAsync($stream)) $decoderType
    $bitmap = Wait-WinRt ($decoder.GetSoftwareBitmapAsync()) $bitmapType
    try {
        $engine = $ocrType::TryCreateFromLanguage($langType::new($Language))
        if (!$engine) { throw "Windows OCR language unavailable: $Language" }
        $result = Wait-WinRt ($engine.RecognizeAsync($bitmap)) $resultType
        $lines = @($result.Lines | ForEach-Object {
            $words = @($_.Words | ForEach-Object {
                $b = $_.BoundingRect
                @{text=$_.Text; x=$b.X; y=$b.Y; w=$b.Width; h=$b.Height}
            })
            @{text=$_.Text; words=$words}
        })
        ConvertTo-Json -InputObject $lines -Depth 4 -Compress
    } finally { $bitmap.Dispose() }
} finally { $stream.Dispose() }
