# 给 dsh-im 的 QQ 桥加入「连发合并」窗口（debounce 2.5s）
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File patch-dsh-im-coalesce.ps1
# 幂等：已打过则直接退出；升级 dsh-im 后重跑一次即可。
$p = 'C:\Users\HUAWEI\.dsh\profiles\desktop\node_modules\@xmanrui\dsh-im\lib\index.js'
if (-not (Test-Path $p)) { Write-Output 'target not found'; exit 1 }

$t = [IO.File]::ReadAllText($p)
if ($t.Contains('__cobFlush')) { Write-Output 'already patched'; exit 0 }

$old = '#_(t){if(this.#s?.aborted)'
$n = ([regex]::Matches($t, [regex]::Escape($old))).Count
if ($n -ne 1) { Write-Output "signature occurrences=$n, aborting"; exit 2 }

$wrapper = @'
#_(t){if(t&&t.__cob!==1&&!t.senderIsBot&&!/^[\/!]/u.test(String(t.content||""))&&(t.kind==="c2c"||t.kind==="group")){const k=(t.kind==="group"?String(t.groupOpenid||""):String(t.senderId||""))+"|"+String(t.senderId||"");const plain=!(t.attachments&&t.attachments.length);const W=Number(process.env.DSH_QQ_COALESCE_MS||2500)||2500;this.__cob=this.__cob||new Map;const o=this.__cob.get(k);if(o){if(o.senderId===t.senderId&&plain&&o.items.length<6){o.items.push(t);clearTimeout(o.timer);o.timer=setTimeout(()=>{void this.__cobFlush(k)},W);o.timer.unref?.();return Promise.resolve()}}else if(plain){const oo={senderId:t.senderId,items:[t]};oo.timer=setTimeout(()=>{void this.__cobFlush(k)},W);oo.timer.unref?.();this.__cob.set(k,oo);return Promise.resolve()}}return this.#_core(t)}
__cobFlush(k){const o=this.__cob&&this.__cob.get(k);if(!o)return;this.__cob.delete(k);if(this.#s?.aborted)return;const b=[];for(const m of o.items){const x=(m.content||"").trim();if(x&&!b.includes(x))b.push(x)}if(!b.length)return;const last=o.items[o.items.length-1];return this.#_core({...last,content:b.join("\n\n"),__cob:1})}
#_core(t){if(this.#s?.aborted)
'@

$new = $wrapper.Replace("`r`n", '').Replace("`n", '')
Copy-Item $p "$p.bak-coalesce" -Force
[IO.File]::WriteAllText($p, $t.Replace($old, $new), (New-Object System.Text.UTF8Encoding($false)))
Write-Output 'patched'