# 在 dsh-im 升级后重放补丁：让群消息不再要求 @（B 方案：群里每条都接）
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File patch-dsh-im.ps1
$p = 'C:\Users\HUAWEI\.dsh\profiles\desktop\node_modules\@xmanrui\dsh-im\lib\index.js'
if (-not (Test-Path $p)) { Write-Output 'target not found'; exit 1 }

$t = [IO.File]::ReadAllText($p)
$old = 'function Lg(n){return!!n&&(n.kind!=="group"||n[fse]===!0||n.rawEventType==="GROUP_AT_MESSAGE_CREATE"||Bse(n).length>0)}'
$new = 'function Lg(n){return!!n}'

if ($t.Contains($new)) { Write-Output 'already patched'; exit 0 }

$count = ([regex]::Matches($t, [regex]::Escape($old))).Count
if ($count -ne 1) { Write-Output "signature occurrences=$count, aborting"; exit 2 }

Copy-Item $p "$p.bak" -Force
[IO.File]::WriteAllText($p, $t.Replace($old, $new), (New-Object System.Text.UTF8Encoding($false)))
Write-Output 'patched'