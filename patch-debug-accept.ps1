# 在 dsh-im 里给 accept() 和 #accept() 打点临时日志（看完即撤）
$p = 'C:\Users\HUAWEI\.dsh\profiles\desktop\node_modules\@xmanrui\dsh-im\src\channels\qq\qq-bridge.mjs'
if (-not (Test-Path $p)) { Write-Output 'target not found'; exit 1 }

$t = [IO.File]::ReadAllText($p)

# 先 patch accept(message) {
$mark1 = 'accept(message) {'
$idx1 = $t.IndexOf($mark1)
if ($idx1 -eq -1) { Write-Output 'mark1 not found'; exit 2 }

$insert1 = "`r`n        console.log('[dsh-im:qq] accept called', { kind: message?.kind, messageId: message?.messageId, groupOpenid: message?.groupOpenid, senderId: message?.senderId, rawEventType: message?.rawEventType, content: typeof message?.content === 'string' ? message.content.slice(0, 40) : message?.content })"
if (-not $t.Contains('[dsh-im:qq] accept called')) {
    $t = $t.Insert($idx1 + $mark1.Length, $insert1)
}

# 再 patch #accept(message) {
$mark2 = '#accept(message) {'
$idx2 = $t.IndexOf($mark2)
if ($idx2 -eq -1) { Write-Output 'mark2 not found'; exit 3 }

$insert2 = "`r`n      console.log('[dsh-im:qq] #accept called', { kind: message?.kind, messageId: message?.messageId, groupOpenid: message?.groupOpenid, senderId: message?.senderId, rawEventType: message?.rawEventType })"
if (-not $t.Contains('[dsh-im:qq] #accept called')) {
    $t = $t.Insert($idx2 + $mark2.Length, $insert2)
}

if ($t.Contains('[dsh-im:qq] accept called') -and $t.Contains('[dsh-im:qq] #accept called')) {
    Copy-Item $p "$p.logbak" -Force
    [IO.File]::WriteAllText($p, $t, (New-Object System.Text.UTF8Encoding($false)))
    Write-Output 'patched'
} else {
    Write-Output 'already patched or something went wrong'
}