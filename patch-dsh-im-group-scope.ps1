# 让 dsh-im 的 QQ 桥按"群机器人设置里的消息范围"决定谁能起 turn
#
# 背景：QQ 没有开放 API 暴露该设置，只能镜像到本地文件。
# 文件：%USERPROFILE%\.dsh\integrations\dsh-im\qq-group-scope.json
#   { "default": "mention-recent", "detected": {...}, "overrides": {...} }
#   三档：all（全部消息，非 @ 也回复）/ mention-recent（仅 @ + 最近消息）/ mention-only（仅 @）
#   优先级：overrides > detected > default
# dsh-im-bubble 插件负责写这个文件；本补丁只负责读。
#
# 幂等：跑过一次就跳过。备份：lib\index.js.bak-scope

param(
    [string]$ProfilePath = "$env:USERPROFILE\.dsh\profiles\desktop"
)

$ErrorActionPreference = 'Stop'
$lib = Join-Path $ProfilePath 'node_modules\@xmanrui\dsh-im\lib\index.js'
if (-not (Test-Path $lib)) { throw "找不到 $lib" }

$text = [System.IO.File]::ReadAllText($lib)

if ($text.Contains('__qqScopeData(')) {
    Write-Host '已经打过群范围补丁，跳过。'
    exit 0
}

$pristine = 'function Lg(n){return!!n&&(n.kind!=="group"||n[fse]===!0||n.rawEventType==="GROUP_AT_MESSAGE_CREATE"||Bse(n).length>0)}'
if (-not $text.Contains($pristine)) {
    throw '找不到 Lg 的原版实现（文件可能已被别的补丁改过），中止，不动文件。'
}

$helpers = @'
function __qqScopeFile(){try{var GM=process.getBuiltinModule;if(typeof GM!=="function")return"";var os=GM("node:os"),path=GM("node:path");return process.env.DSH_QQ_SCOPE_FILE||path.join(os.homedir(),".dsh","integrations","dsh-im","qq-group-scope.json")}catch{return""}}
function __qqScopeData(){try{var fs=process.getBuiltinModule("node:fs"),p=__qqScopeFile();if(!p)return null;var now=Date.now(),c=globalThis.__qqScopeC;if(c&&now-c.at<3000)return c.data;var st=fs.statSync(p,{throwIfNoEntry:!1});if(!st){globalThis.__qqScopeC={at:now,data:null};return null}if(c&&c.mt===st.mtimeMs){c.at=now;return c.data}var data=JSON.parse(fs.readFileSync(p,"utf8")||"{}");globalThis.__qqScopeC={at:now,mt:st.mtimeMs,data:data};return data}catch{return null}}
function __qqScope(g){try{var d=__qqScopeData(),v=(d&&d.effective&&g&&d.effective[g])||(d&&d.default)||"mention-recent";return v==="all"||v==="mention-only"||v==="mention-recent"?v:"mention-recent"}catch{return"mention-recent"}}
function Lg(n){if(!n)return!1;if(n.kind!=="group")return!0;if(__qqScope(n.groupOpenid||n.groupOpenId||n.group_openid)==="all")return!0;return n[fse]===!0||n.rawEventType==="GROUP_AT_MESSAGE_CREATE"||Bse(n).length>0}
'@

$replacement = $helpers.TrimEnd() 
$patched = $text.Replace($pristine, $replacement)

Copy-Item $lib "$lib.bak-scope" -Force
[System.IO.File]::WriteAllText($lib, $patched)

# 语法检查（ESM 需要 .mjs 后缀）
$check = Join-Path $env:TEMP 'dshim-scope-check.mjs'
Copy-Item $lib $check -Force
node --check $check
if ($LASTEXITCODE -ne 0) {
    Copy-Item "$lib.bak-scope" $lib -Force
    throw '语法检查失败，已回滚。'
}
Remove-Item $check -Force -ErrorAction SilentlyContinue

Write-Host '群范围补丁完成：Lg 现在按 qq-group-scope.json 决定是否起 turn。'