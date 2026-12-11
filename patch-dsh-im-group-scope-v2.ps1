# 群范围补丁 v2：修 Lg 读群 id 的字段名回退（groupOpenid / groupOpenId / group_openid）
$ErrorActionPreference = 'Stop'
$lib = 'C:\Users\HUAWEI\.dsh\profiles\desktop\node_modules\@xmanrui\dsh-im\lib\index.js'
if (-not (Test-Path $lib)) { throw "找不到 $lib" }
$text = [IO.File]::ReadAllText($lib)
if (-not $text.Contains('__qqScopeData(')) { throw 'run patch-dsh-im-group-scope.ps1 (v1) first' }
$old = 'if(__qqScope(n.groupOpenid)==="all")'
$new = 'if(__qqScope(n.groupOpenid||n.groupOpenId||n.group_openid)==="all")'
if ($text.Contains($new)) { Write-Host 'already v2, skip'; exit 0 }
if (-not $text.Contains($old)) { throw 'old Lg field read not found, abort' }
Copy-Item $lib "$lib.bak-scope-v2" -Force
[IO.File]::WriteAllText($lib, $text.Replace($old, $new), (New-Object System.Text.UTF8Encoding($false)))
$chk = Join-Path $env:TEMP 'dshim-check-scopev2.mjs'
Copy-Item $lib $chk -Force
node --check $chk
if ($LASTEXITCODE -ne 0) { Copy-Item "$lib.bak-scope-v2" $lib -Force; Remove-Item $chk -Force; throw 'syntax check failed, rolled back' }
Remove-Item $chk -Force
Write-Host 'scope v2 ok: group id field fallback applied'