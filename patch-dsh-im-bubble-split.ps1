# dsh-im QQ 终稿按"句末换行"拆成多条消息（v1）
# 规则（大哥 2026-11-07 18:5x 确认）：
#   换行符前面是 句号/感叹/问号/省略号/表情/普通文字 → 可以作为一条独立消息
#   换行符前面是 冒号/逗号/顿号/分号/开括号/破折号/开引号 → 不能拆，并到同一条里
# 幂等：已含 __bubParts 则跳过；备份 .bak-bub；node --check 失败自动回滚。
$ErrorActionPreference = 'Stop'
$lib = 'C:\Users\HUAWEI\.dsh\profiles\desktop\node_modules\@xmanrui\dsh-im\lib\index.js'
$text = [IO.File]::ReadAllText($lib)

if ($text.Contains('__bubParts(')) { Write-Host 'already patched, skip'; exit 0 }

$anchor = 'async function Eh(n,t,o,{logger:a,signal:e,requireComplete:i=!1,passiveRepliesUsed:A=0}={}){let r=ig(o),s=[]'
if (-not $text.Contains($anchor)) { Write-Host 'anchor not found, abort'; exit 1 }

$helper = @'
function __bubParts(n){const text=typeof n=="string"?n:"";if(!text.trim())return[];const lines=text.replace(/\r\n?/g,"\n").split("\n");const parts=[];let cur="";const tail=/[：:，,、；;（(【\[《“‘"'\u2014\u2013\-\/]$/u;const push=()=>{const t=cur.trim();if(t)parts.push(t);cur=""};for(const raw of lines){const line=raw.replace(/\s+$/,"").trim();if(!line){push();continue}cur=cur?cur+"\n"+line:line;if(!tail.test(line))push()}push();if(parts.length>4){const head=parts.slice(0,3);head.push(parts.slice(3).join("\n"));return head}return parts}
'@

$replacement = $helper + 'async function Eh(n,t,o,{logger:a,signal:e,requireComplete:i=!1,passiveRepliesUsed:A=0}={}){let r=__bubParts(o).flatMap(q=>ig(q)),s=[]'
$patched = $text.Replace($anchor, $replacement)
if ($patched -eq $text) { Write-Host 'replace had no effect, abort'; exit 1 }

$bak = "$lib.bak-bub"
if (-not (Test-Path $bak)) { Copy-Item $lib $bak }
[IO.File]::WriteAllText($lib, $patched, (New-Object System.Text.UTF8Encoding($false)))
Write-Host 'patched ok'

$chk = Join-Path $env:TEMP 'dshim-check2.mjs'
Copy-Item $lib $chk -Force
node --check $chk
if ($LASTEXITCODE -ne 0) {
    Copy-Item $bak $lib -Force
    Remove-Item $chk -Force
    Write-Host 'syntax check failed, rolled back'
    exit 1
}
Remove-Item $chk -Force
Write-Host 'node --check passed'