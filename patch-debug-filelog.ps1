# 在 dsh-im 里给 accept() 和 #accept() 打点到本地文件（看完即撤）
$p = 'C:\Users\HUAWEI\.dsh\profiles\desktop\node_modules\@xmanrui\dsh-im\src\channels\qq\qq-bridge.mjs'
if (-not (Test-Path $p)) { Write-Output 'target not found'; exit 1 }

$t = [IO.File]::ReadAllText($p)

# 先确保文件开头有 fs require
if (-not $t.Contains("import { appendFileSync } from 'node:fs';")) {
    $importIdx = $t.IndexOf("import ")
    if ($importIdx -ge 0) {
        $lineEnd = $t.IndexOf("`r`n", $importIdx)
        if ($lineEnd -lt 0) { $lineEnd = $t.IndexOf("`n", $importIdx) }
        if ($lineEnd -ge 0) {
            $t = $t.Insert($lineEnd + 1, "import { appendFileSync } from 'node:fs';`r`n")
        }
    }
}

# patch accept(message) {
$mark1 = 'accept(message) {'
$idx1 = $t.IndexOf($mark1)
if ($idx1 -eq -1) { Write-Output 'mark1 not found'; exit 2 }

$insert1 = "`r`n        appendFileSync('D:\\DSH工作区\\大肥鱼\\tmp\\dsh-im-debug.log', `[` + new Date().toISOString() + `] accept called: kind=${message?.kind} msgId=${message?.messageId} group=${message?.groupOpenid} sender=${message?.senderId} event=${message?.rawEventType} text=${typeof message?.content==='string'?message.content.slice(0,60):message?.content}` + `\r\n`)"
if (-not $t.Contains('[dsh-im:qq] file accept called')) {
    $t = $t.Insert($idx1 + $mark1.Length, $insert1)
}

# patch #accept(message) {
$mark2 = '#accept(message) {'
$idx2 = $t.IndexOf($mark2)
if ($idx2 -eq -1) { Write-Output 'mark2 not found'; exit 3 }

$insert2 = "`r`n      appendFileSync('D:\\DSH工作区\\大肥鱼\\tmp\\dsh-im-debug.log', `[` + new Date().toISOString() + `] #accept called: kind=${message?.kind} msgId=${message?.messageId} group=${message?.groupOpenid} sender=${message?.senderId} event=${message?.rawEventType}` + `\r\n`)"
if (-not $t.Contains('[dsh-im:qq] file #accept called')) {
    $t = $t.Insert($idx2 + $mark2.Length, $insert2)
}

if ($t.Contains('[dsh-im:qq] file accept called') -and $t.Contains('[dsh-im:qq] file #accept called')) {
    Copy-Item $p "$p.filelogbak" -Force
    [IO.File]::WriteAllText($p, $t, (New-Object System.Text.UTF8Encoding($false)))
    Write-Output 'patched to file'
} else {
    Write-Output 'already patched or failed'
}