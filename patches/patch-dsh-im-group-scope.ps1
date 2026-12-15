# Group message scope patch for @xmanrui/dsh-im
#
# WHY: QQ bot platform delivers every group message only when the group-robot
#      'message scope' is set to 'all'. dsh-im then re-gates inbound group
#      messages by 'addressed to bot' and drops the rest.
#      This patch lets that gate consult qq-group-scope.json instead, so
#      scope=all really means 'ambient group messages start a turn'.
#
# FILE READ: %USERPROFILE%\.dsh\integrations\dsh-im\qq-group-scope.json
#   { default, effective: { groupOpenid: all|mention-recent|mention-only } }
#   Priority: effective[group] > default > mention-recent
#
# IDEMPOTENT: exits 0 when the marker __qqScopeData( is already present.
# SAFE: anchors are matched exactly; if the bundle changed, it aborts
#       without touching the file. Backup: lib/index.js.bak-scope
#       Syntax is verified with `node --check`; failure rolls back.
#
# USAGE:
#   powershell -NoProfile -ExecutionPolicy Bypass -File patch-dsh-im-group-scope.ps1
#   powershell ... -File patch-dsh-im-group-scope.ps1 -DryRun

param(
    [string]$ProfilePath = $(if ($env:DSH_PROFILE_DIR) { $env:DSH_PROFILE_DIR } else { Join-Path $env:USERPROFILE '.dsh\profiles\desktop' }),
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$lib = Join-Path $ProfilePath 'node_modules\@xmanrui\dsh-im\lib\index.js'
if (-not (Test-Path -LiteralPath $lib)) { throw "bundle not found: $lib" }

$text = [System.IO.File]::ReadAllText($lib)
if ($text.Contains('__qqScopeData(')) {
    Write-Host 'ALREADY_PATCHED (marker __qqScopeData found)'
    exit 0
}

# Current bundle names the gate 'pl'; older bundles named it 'Lg'.
$anchors = @(
    'function pl(n){return!!n&&(n.kind!=="group"||n[Zle]===!0||n.rawEventType==="GROUP_AT_MESSAGE_CREATE"||Xle(n).length>0)}',
    'function Lg(n){return!!n&&(n.kind!=="group"||n[fse]===!0||n.rawEventType==="GROUP_AT_MESSAGE_CREATE"||Bse(n).length>0)}'
)
$anchor = $null
$fnName = $null
foreach ($candidate in $anchors) {
    if ($text.Contains($candidate)) { $anchor = $candidate; break }
}
if (-not $anchor) {
    Write-Host 'ANCHOR_MISSING: gate function not recognised; bundle changed, nothing written.'
    exit 2
}

$helpers = @'
function __qqScopeFile(){try{var GM=process.getBuiltinModule;if(typeof GM!=="function")return"";var os=GM("node:os"),path=GM("node:path");return process.env.DSH_QQ_SCOPE_FILE||path.join(os.homedir(),".dsh","integrations","dsh-im","qq-group-scope.json")}catch{return""}}
function __qqScopeData(){try{var fs=process.getBuiltinModule("node:fs"),p=__qqScopeFile();if(!p)return null;var now=Date.now(),c=globalThis.__qqScopeC;if(c&&now-c.at<3000)return c.data;var st=fs.statSync(p,{throwIfNoEntry:!1});if(!st){globalThis.__qqScopeC={at:now,data:null};return null}if(c&&c.mt===st.mtimeMs){c.at=now;return c.data}var data=JSON.parse(fs.readFileSync(p,"utf8")||"{}");globalThis.__qqScopeC={at:now,mt:st.mtimeMs,data:data};return data}catch{return null}}
function __qqScope(n){try{var d=__qqScopeData(),g=n&&(n.groupOpenid||n.groupOpenId||n.group_openid),v=(d&&d.effective&&g&&d.effective[g])||(d&&d.default)||"mention-recent";return v==="all"||v==="mention-only"||v==="mention-recent"?v:"mention-recent"}catch{return"mention-recent"}}
'@

# Replace the gate body with a scope-aware version, keeping the original rule as fallback.
$replacement = $helpers.TrimEnd() + "`n" + `
  'function pl(n){if(!n)return!1;if(n.kind!=="group")return!0;if(__qqScope(n)==="all")return!0;return n[Zle]===!0||n.rawEventType==="GROUP_AT_MESSAGE_CREATE"||Xle(n).length>0}'
if ($anchor.StartsWith('function Lg(')) {
    $replacement = $helpers.TrimEnd() + "`n" + `
      'function Lg(n){if(!n)return!1;if(n.kind!=="group")return!0;if(__qqScope(n)==="all")return!0;return n[fse]===!0||n.rawEventType==="GROUP_AT_MESSAGE_CREATE"||Bse(n).length>0}'
}

$patched = $text.Replace($anchor, $replacement)
if ($patched -eq $text) { throw 'replace produced no change; abort' }
if (-not $patched.Contains('__qqScopeData(')) { throw 'marker missing after replace; abort' }

$check = Join-Path ([System.IO.Path]::GetTempPath()) 'dshim-scope-check.mjs'
[System.IO.File]::WriteAllText($check, $patched, (New-Object System.Text.UTF8Encoding($false)))
node --check $check
if ($LASTEXITCODE -ne 0) {
    Remove-Item $check -Force -ErrorAction SilentlyContinue
    throw 'syntax check failed; nothing written'
}
Remove-Item $check -Force -ErrorAction SilentlyContinue

if ($DryRun) {
    Write-Host 'DRY_RUN_OK: anchor matched and patched copy passes node --check; live file untouched.'
    exit 0
}

$bak = $lib + '.bak-scope'
Copy-Item -LiteralPath $lib -Destination $bak -Force
try {
    [System.IO.File]::WriteAllText($lib, $patched, (New-Object System.Text.UTF8Encoding($false)))
} catch {
    Copy-Item -LiteralPath $bak -Destination $lib -Force
    throw 'write failed; restored from backup'
}

$verify = [System.IO.File]::ReadAllText($lib)
if (-not $verify.Contains('__qqScopeData(')) {
    Copy-Item -LiteralPath $bak -Destination $lib -Force
    throw 'verification failed; restored from backup'
}
Write-Host "PATCHED: gate now honours qq-group-scope.json (backup: $bak)"
Write-Host 'Restart DSH for the patched bundle to load.'