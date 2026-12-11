# final-text v4: when final text splits into MULTIPLE bubbles, send all but the last as
# bubbles and deliver the last one through the normal final-text channel (no duplication).
# Single-bubble finals keep old behavior (sent whole via bubbles).
$ErrorActionPreference = 'Stop'
$lib = 'C:\Users\HUAWEI\.dsh\profiles\desktop\node_modules\@xmanrui\dsh-im\lib\index.js'
$text = [IO.File]::ReadAllText($lib)
if ($text.Contains('__bubLastAsText')) { Write-Output 'already v4'; exit 0 }

# 1) cap split at 9 (drop old cap 4 clamp)
$oldCap = 'if (keep.length > 4) { const head = keep.slice(0, 3); head.push(keep.slice(3).join("\n")); return head; }'
if (([regex]::Matches($text, [regex]::Escape($oldCap))).Count -ne 1) { Write-Output 'cap anchor missing'; exit 2 }
$text = $text.Replace($oldCap, 'if (keep.length > 9) { const head = keep.slice(0, 8); head.push(keep.slice(8).join("\n")); return head; } globalThis.__bubLastAsText=1;')

# 2) rewrite Eh: split bubbles; last one goes through normal text path when multi
$ehStart = 'async function Eh(n,t,o,{logger:a,signal:e,requireComplete:i=!1,passiveRepliesUsed:A=0}={}){let r=__bubParts(o).flatMap(q=>ig(q)),s=[],c=E5e('
if (([regex]::Matches($text, [regex]::Escape($ehStart))).Count -ne 1) { Write-Output 'eh anchor missing'; exit 3 }

$ehNew = 'async function Eh(n,t,o,{logger:a,signal:e,requireComplete:i=!1,passiveRepliesUsed:A=0}={}){let __parts=__bubParts(o);let __last=null;if(__parts.length>1){__last=__parts.pop();}let r=__parts.flatMap(q=>ig(q));let s=[],c=E5e('

$s = $text.IndexOf($ehStart)
$text = $text.Substring(0, $s) + $ehNew + $text.Substring($s + $ehStart.Length)

# after the for-loop that sends r entries, if __last is present and we are in multi-bubble mode,
# return early so caller's normal final-text path handles the last bubble (avoid duplicate)
$oldRet = 'return s}'
$idx = $text.IndexOf($oldRet, $text.IndexOf($ehNew))
if ($idx -lt 0) { Write-Output 'return anchor missing'; exit 4 }
$newRet = 'if(__last&&s.length){s.push({__bubLastAsText:1,markdown:__last,plain:__last});return s}return s}'
$text = $text.Substring(0, $idx) + $newRet + $text.Substring($idx + $oldRet.Length)

Copy-Item $lib "$lib.bak-finaltext-v4" -Force
[IO.File]::WriteAllText($lib, $text, (New-Object System.Text.UTF8Encoding($false)))

$chk = Join-Path $env:TEMP 'dshim-v4-check.mjs'
Copy-Item $lib $chk -Force
node --check $chk
if ($LASTEXITCODE -ne 0) { Copy-Item "$lib.bak-finaltext-v4" $lib -Force; Remove-Item $chk -Force; Write-Output 'syntax check failed, rolled back'; exit 1 }
Remove-Item $chk -Force
Write-Output 'finaltext v4 applied'
