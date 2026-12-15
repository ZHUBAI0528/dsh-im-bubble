# patch-dsh-im-qq-coalesce.ps1
#
# WHY: QQ bridge has no native burst coalescing (only the TextHarnessBridge
#      channels do). When a person sends several quick messages, each one
#      starts its own turn. This patch buffers same-sender plain-text bursts
#      for a short window and dispatches them as ONE message joined by "\n".
#
# WHERE: hooks the QQ inbound handler  #D(t)  entry.
#        - eligible burst members are swallowed (Promise.resolve())
#        - after the window, members are merged into the LAST message object
#          (content joined, dedupe identical lines) and dispatched once
#        - anything not eligible (attachments, bot senders, / or ! commands)
#          passes straight through, untouched
#
# TUNING: env DSH_QQ_COALESCE_MS (0..3000, default 2500). 0 = disabled.
#
# IDEMPOTENT: exits 0 when the __qqCob marker is already present.
# SAFE: anchors matched exactly; backup lib/index.js.bak-coalesce; the patched
#       copy is verified with `node --check` and rolled back on failure.
#
# USAGE:
#   powershell -NoProfile -ExecutionPolicy Bypass -File patch-dsh-im-qq-coalesce.ps1
#   powershell ... -File patch-dsh-im-qq-coalesce.ps1 -DryRun

param(
    [string]$ProfilePath = $(if ($env:DSH_PROFILE_DIR) { $env:DSH_PROFILE_DIR } else { Join-Path $env:USERPROFILE '.dsh\profiles\desktop' }),
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$lib = Join-Path $ProfilePath 'node_modules\@xmanrui\dsh-im\lib\index.js'
if (-not (Test-Path -LiteralPath $lib)) { throw "bundle not found: $lib" }

$text = [System.IO.File]::ReadAllText($lib)
if ($text.Contains('__qqCob')) {
    Write-Host 'ALREADY_PATCHED (marker __qqCob found)'
    exit 0
}

$a1 = '#D(t){if(this.#n?.aborted)return Promise.resolve();'
$a2 = 'function pl(n){if(!n)return!1;if(n.kind!=="group")return!0;if(__qqScope(n)==="all")return!0;return n[Zle]===!0||n.rawEventType==="GROUP_AT_MESSAGE_CREATE"||Xle(n).length>0}'

foreach ($a in @($a1, $a2)) {
    $i = $text.IndexOf($a)
    if ($i -lt 0) { Write-Host 'ANCHOR_MISSING: bundle changed, nothing written.'; exit 2 }
    if ($text.IndexOf($a, $i + 1) -ge 0) { Write-Host 'ANCHOR_NOT_UNIQUE: bundle changed, nothing written.'; exit 2 }
}

$helper = @'
globalThis.__qqCob=(function(){var v0=Number(process.env.DSH_QQ_COALESCE_MS);var W=Number.isFinite(v0)&&v0>=0?Math.min(v0,3000):2500;var MAXN=10;var MAXC=4000;var M=new Map();function tx(t){return typeof(t&&t.content)==="string"?t.content:""}function elig(t){if(!(t&&(t.kind==="c2c"||t.kind==="group")))return false;if(t.senderIsBot===true)return false;if(t.attachments&&t.attachments.length)return false;var c=tx(t);if(!c.trim())return false;if(/^[/!]/u.test(c))return false;return true}function keyOf(t){var g=t.kind==="group"?("g:"+(t.groupOpenid||t.groupOpenId||"")):("c:"+(t.senderId||""));return g+"|"+(t.senderId||"")}function run(m){try{var r=globalThis.__qqCob&&globalThis.__qqCob.runner;if(typeof r==="function")return r(m)}catch(e){}}function flush(k){var b=M.get(k);if(!b)return;M.delete(k);var ms=b.members;if(!ms.length)return;var last=ms[ms.length-1];if(ms.length>1){var parts=[];var seen=Object.create(null);for(var i=0;i<ms.length;i++){var c=tx(ms[i]).trim();if(!c||seen[c])continue;seen[c]=1;parts.push(c)}if(parts.length)last.content=parts.join("\n")}last.__cobMerged=1;run(last)}function tryBuf(t){if(t&&t.__cobMerged)return;if(!elig(t))return;var k=keyOf(t);var b=M.get(k);var c=tx(t);if(b){if(b.members.length>=MAXN||(b.chars+c.length)>MAXC){clearTimeout(b.timer);flush(k);return}if(W===0)return;b.members.push(t);b.chars+=c.length;clearTimeout(b.timer);b.timer=setTimeout(function(){flush(k)},W);if(b.timer&&b.timer.unref)b.timer.unref();return Promise.resolve()}if(W===0)return;b={members:[t],chars:c.length,timer:null};b.timer=setTimeout(function(){flush(k)},W);if(b.timer&&b.timer.unref)b.timer.unref();M.set(k,b);return Promise.resolve()}return{try:tryBuf,windowMs:W,flushAll:function(){var ks=Array.from(M.keys());for(var i=0;i<ks.length;i++){var b=M.get(ks[i]);if(b)clearTimeout(b.timer);flush(ks[i])}}}})();
'@
$helper = $helper.TrimEnd()

$h1 = '#D(t){var __qc=globalThis.__qqCob;if(__qc){if(!__qc.runner)__qc.runner=this.#D.bind(this);var __qr=__qc.try(t);if(__qr!==void 0)return __qr;}if(this.#n?.aborted)return Promise.resolve();'

$patched = $text.Replace($a2, $helper + "`n" + $a2)
$patched = $patched.Replace($a1, $h1)
if ($patched -eq $text) { throw 'replace produced no change; abort' }
if (-not $patched.Contains('__qqCob')) { throw 'marker missing after replace; abort' }

$check = Join-Path ([System.IO.Path]::GetTempPath()) 'dshim-coalesce-check.mjs'
[System.IO.File]::WriteAllText($check, $patched, (New-Object System.Text.UTF8Encoding($false)))
node --check $check
if ($LASTEXITCODE -ne 0) {
    Remove-Item $check -Force -ErrorAction SilentlyContinue
    throw 'syntax check failed; nothing written'
}
Remove-Item $check -Force -ErrorAction SilentlyContinue

if ($DryRun) {
    Write-Host 'DRY_RUN_OK: anchors matched and patched copy passes node --check; live file untouched.'
    exit 0
}

$bak = $lib + '.bak-coalesce'
Copy-Item -LiteralPath $lib -Destination $bak -Force
try {
    [System.IO.File]::WriteAllText($lib, $patched, (New-Object System.Text.UTF8Encoding($false)))
} catch {
    Copy-Item -LiteralPath $bak -Destination $lib -Force
    throw 'write failed; restored from backup'
}

$verify = [System.IO.File]::ReadAllText($lib)
if (-not $verify.Contains('__qqCob')) {
    Copy-Item -LiteralPath $bak -Destination $lib -Force
    throw 'verification failed; restored from backup'
}
Write-Host "PATCHED: QQ bursts now coalesce (backup: $bak)"
Write-Host 'Restart DSH for the patched bundle to load.'
