# coalesce v3: window 3000ms, cap 10, 4000-char ceiling, flush-in-place on overflow
$ErrorActionPreference = 'Stop'
$lib = 'C:\Users\HUAWEI\.dsh\profiles\desktop\node_modules\@xmanrui\dsh-im\lib\index.js'
if (-not (Test-Path $lib)) { Write-Output 'target not found'; exit 1 }
$text = [IO.File]::ReadAllText($lib)
if ($text.Contains('__cobV3')) { Write-Output 'already v3'; exit 0 }

$startMark = '#_(t){if(t&&t.__cob!==1'
$endMark = 'return this.#_core(merged)}'
$c1 = ([regex]::Matches($text, [regex]::Escape($startMark))).Count
$c2 = ([regex]::Matches($text, [regex]::Escape($endMark))).Count
if ($c1 -ne 1 -or $c2 -ne 1) { Write-Output "anchor mismatch start=$c1 end=$c2"; exit 2 }

$s = $text.IndexOf($startMark)
$e = $text.IndexOf($endMark)
if ($e -lt $s) { Write-Output 'order error'; exit 3 }
$oldLen = ($e + $endMark.Length) - $s

$new = @'
#_(t){if(t&&t.__cob!==1&&!t.senderIsBot&&!/^[\/!]/u.test(String(t.content||""))&&(t.kind==="c2c"||t.kind==="group")){const k=(t.kind==="group"?String(t.groupOpenid||""):String(t.senderId||""))+"|"+String(t.senderId||"");const plain=!(t.attachments&&t.attachments.length);const W=Number(process.env.DSH_IM_COALESCE_MS||process.env.DSH_QQ_COALESCE_MS||3000)||3000;const CAP=10,CHARS=4000;globalThis.__cobV3=1;this.__cob=this.__cob||new Map;const o=this.__cob.get(k);if(o){if(o.senderId===t.senderId&&plain){o.items.push(t);let n=0;for(const m of o.items)n+=String(m.content||"").length;clearTimeout(o.timer);o.timer=null;if(o.items.length>=CAP||n>=CHARS){void this.__cobFlush(k);return Promise.resolve()}o.timer=setTimeout(()=>{void this.__cobFlush(k)},W);o.timer.unref?.();return Promise.resolve()}}else if(plain){const oo={senderId:t.senderId,items:[t]};oo.timer=setTimeout(()=>{void this.__cobFlush(k)},W);oo.timer.unref?.();this.__cob.set(k,oo);return Promise.resolve()}}return this.#_core(t)}__cobFlush(k){const o=this.__cob&&this.__cob.get(k);if(!o)return;this.__cob.delete(k);if(this.#s?.aborted)return;const b=[];for(const m of o.items){const x=(m.content||"").trim();if(x&&!b.includes(x))b.push(x)}if(!b.length)return;const last=o.items[o.items.length-1];const addr=o.items.filter(m=>Lg(m)).pop();const merged={...last,content:b.join("\n\n"),__cob:1};if(addr){merged.rawEventType="GROUP_AT_MESSAGE_CREATE";if(merged.kind==="group")merged[fse]=!0}return this.#_core(merged)}
'@
$new = $new.Trim()
if (-not $new.StartsWith('#_(t){') -or -not $new.EndsWith('return this.#_core(merged)}')) { Write-Output 'helper malformed'; exit 4 }

$out = $text.Substring(0, $s) + $new + $text.Substring($s + $oldLen)
Copy-Item $lib "$lib.bak-coalesce-v3" -Force
[IO.File]::WriteAllText($lib, $out, (New-Object System.Text.UTF8Encoding($false)))

$chk = Join-Path $env:TEMP 'dshim-v3-check.mjs'
Copy-Item $lib $chk -Force
node --check $chk
if ($LASTEXITCODE -ne 0) { Copy-Item "$lib.bak-coalesce-v3" $lib -Force; Remove-Item $chk -Force; Write-Output 'syntax check failed, rolled back'; exit 1 }
Remove-Item $chk -Force
Write-Output ('coalesce v3 applied, delta=' + ($out.Length - $text.Length))
