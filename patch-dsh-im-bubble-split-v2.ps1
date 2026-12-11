# 终稿拆条 v2：在 v1 基础上加占位符过滤（纯「正文留空」类文本整条丢弃）
# 幂等：已含 __bubIsPlaceholder 则跳过；备份 lib\index.js.bak-bub-ph；node --check 失败自动回滚。
$ErrorActionPreference = 'Stop'
$lib = 'C:\Users\HUAWEI\.dsh\profiles\desktop\node_modules\@xmanrui\dsh-im\lib\index.js'
$helperFile = Join-Path $PSScriptRoot 'bubhelper.js'
if (-not (Test-Path $lib)) { throw "missing $lib" }
if (-not (Test-Path $helperFile)) { throw "missing $helperFile" }
$text = [IO.File]::ReadAllText($lib)
if ($text.Contains('__bubIsPlaceholder(')) { Write-Host 'already v2, skip'; exit 0 }
$helper = [IO.File]::ReadAllText($helperFile).TrimEnd()
$i = $text.IndexOf('function __bubParts(n){')
if ($i -lt 0) { throw 'no __bubParts - run patch-dsh-im-bubble-split.ps1 (v1) first' }
$j = $text.IndexOf('async function Eh(n,t,o,', $i)
if ($j -lt 0) { throw 'no Eh anchor, abort' }
$patched = $text.Substring(0, $i) + $helper + [Environment]::NewLine + $text.Substring($j)
if ($patched -eq $text) { throw 'no change, abort' }
Copy-Item $lib "$lib.bak-bub-ph" -Force
[IO.File]::WriteAllText($lib, $patched, (New-Object System.Text.UTF8Encoding($false)))
$chk = Join-Path $env:TEMP 'dshim-check-bubph.mjs'
Copy-Item $lib $chk -Force
node --check $chk
if ($LASTEXITCODE -ne 0) { Copy-Item "$lib.bak-bub-ph" $lib -Force; Remove-Item $chk -Force; throw 'syntax check failed, rolled back' }
Remove-Item $chk -Force
Write-Host 'v2 ok: placeholder-only final text is dropped'