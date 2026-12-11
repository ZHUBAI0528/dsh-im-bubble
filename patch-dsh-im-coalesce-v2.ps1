# 二次微调：合并窗口 5s + 合并时保留 @ 标记（v2）
# 幂等：检测 __cobV2 标记，已打过直接跳过。
$ErrorActionPreference = 'Stop'
$lib = 'C:\Users\HUAWEI\.dsh\profiles\desktop\node_modules\@xmanrui\dsh-im\lib\index.js'
$text = [IO.File]::ReadAllText($lib)

if ($text.Contains('__cobV2')) { Write-Host '已经是 v2，跳过'; exit 0 }
if (-not $text.Contains('__cobFlush')) { Write-Host '找不到 coalesce 补丁，先跑 patch-dsh-im-coalesce.ps1'; exit 1 }

$oldWin = 'const W=Number(process.env.DSH_QQ_COALESCE_MS||2500)||2500;'
$newWin = 'const W=Number(process.env.DSH_QQ_COALESCE_MS||5000)||5000;globalThis.__cobV2=1;'
if ($text.Contains($oldWin)) { $text = $text.Replace($oldWin, $newWin) } else { Write-Host '窗口表达式已变，跳过'; }

$oldFlush = 'return this.#_core({...last,content:b.join("\n\n"),__cob:1})'
$newFlush = 'const addr=o.items.filter(m=>Lg(m)).pop();const merged={...last,content:b.join("\n\n"),__cob:1};if(addr){merged.rawEventType="GROUP_AT_MESSAGE_CREATE";if(merged.kind==="group")merged[fse]=!0}return this.#_core(merged)'
if ($text.Contains($oldFlush)) { $text = $text.Replace($oldFlush, $newFlush) } else { Write-Host 'flush 表达式已变，跳过'; }

$bak = "$lib.bak-coalesce-v2"
if (-not (Test-Path $bak)) { Copy-Item $lib $bak }
[IO.File]::WriteAllText($lib, $text, (New-Object System.Text.UTF8Encoding($false)))
Write-Host '已写入 v2'

# 语法检查（ESM 需 .mjs 后缀）
$chk = Join-Path $env:TEMP 'dshim-check.mjs'
Copy-Item $lib $chk -Force
node --check $chk
if ($LASTEXITCODE -ne 0) {
    Copy-Item $bak $lib -Force
    Write-Host '语法检查失败，已回滚'
    exit 1
}
Remove-Item $chk -Force
Write-Host 'node --check 通过'