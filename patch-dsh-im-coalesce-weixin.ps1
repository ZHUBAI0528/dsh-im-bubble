# weixin coalesce: debounce inbound turns at #b (3000ms / cap10 / 4000 chars), fallback-safe
$ErrorActionPreference = 'Stop'
$lib = 'C:\Users\HUAWEI\.dsh\profiles\desktop\node_modules\@xmanrui\dsh-im\lib\index.js'
$text = [IO.File]::ReadAllText($lib)
if ($text.Contains('__wxCobFlush')) { Write-Output 'already patched'; exit 0 }

$startMark = '#b(t,o,a,{releaseMessageId:e=!0'
$endMark = 'return this.#p.set(a,c),c}'
$c1 = ([regex]::Matches($text, [regex]::Escape($startMark))).Count
$c2 = ([regex]::Matches($text, [regex]::Escape($endMark))).Count
if ($c1 -ne 1 -or $c2 -ne 1) { Write-Output "anchor mismatch start=$c1 end=$c2"; exit 2 }

$s = $text.IndexOf($startMark)
$e = $text.IndexOf($endMark)
if ($e -lt $s) { Write-Output 'order error'; exit 3 }
$oldLen = ($e + $endMark.Length) - $s
$body = $text.Substring($s, $oldLen)
if (-not $body.StartsWith('#b(')) { Write-Output 'body start unexpected'; exit 4 }
$core = '#_bCore(' + $body.Substring(3)

$add = @'
#b(t,o,a,e={}){const p=e||{};try{if(!t||typeof t!=="object"||t.__cobWx===1||p.batchSubmission||this.__wxCobOff===1)return this.#_bCore(t,o,a,p);const parsed=this.#m(t);const txt=String(parsed?.content||"").trim();const hasMedia=!!((parsed?.images&&parsed.images.length)||(parsed?.files&&parsed.files.length));if(txt.length<1||hasMedia||/^[\/!]/u.test(txt))return this.#_bCore(t,o,a,p);const W=Number(process.env.DSH_IM_COALESCE_WECHAT_MS||3000)||3000,CAP=10,CHARS=4000;this.__wxCob=this.__wxCob||new Map;const key=String(a||"")+"|"+String(t.from_user_id||"");let bucket=this.__wxCob.get(key);if(!bucket){bucket={a:a,items:[],timer:null};this.__wxCob.set(key,bucket)}bucket.items.push({t:t,o:o,p:p});let n=0;for(const it of bucket.items)n+=String(it.t?.item_list?.[0]?.text_item?.text||"").length;clearTimeout(bucket.timer);bucket.timer=null;if(bucket.items.length>=CAP||n>=CHARS){void this.__wxCobFlush(key);return Promise.resolve()}bucket.timer=setTimeout(()=>{void this.__wxCobFlush(key)},W);bucket.timer.unref?.();return Promise.resolve()}catch(u){return this.#_bCore(t,o,a,p)}}
__wxCobFlush(key){const bucket=this.__wxCob&&this.__wxCob.get(key);if(!bucket)return;this.__wxCob.delete(key);if(this.#c?.aborted)return;const texts=[];for(const it of bucket.items){const x=String(it.t?.item_list?.[0]?.text_item?.text||"").trim();if(x&&!texts.includes(x))texts.push(x)}if(!texts.length)return;const lastIt=bucket.items[bucket.items.length-1];for(let i=0;i<bucket.items.length-1;i+=1){try{this.#y.delete(bucket.items[i].o)}catch{}}const merged={...lastIt.t,item_list:[{type:1,text_item:{text:texts.join("\n\n")}}],__cobWx:1};try{return this.#_bCore(merged,lastIt.o,bucket.a,lastIt.p)}catch(u){return this.#_bCore(lastIt.t,lastIt.o,bucket.a,lastIt.p)}}
'@
$add = $add.Trim()

$out = $text.Substring(0, $s) + $core + $add + $text.Substring($s + $oldLen)
Copy-Item $lib "$lib.bak-wxcob" -Force
[IO.File]::WriteAllText($lib, $out, (New-Object System.Text.UTF8Encoding($false)))

$chk = Join-Path $env:TEMP 'dshim-wxcob-check.mjs'
Copy-Item $lib $chk -Force
node --check $chk
if ($LASTEXITCODE -ne 0) { Copy-Item "$lib.bak-wxcob" $lib -Force; Remove-Item $chk -Force; Write-Output 'syntax check failed, rolled back'; exit 1 }
Remove-Item $chk -Force
Write-Output ('weixin coalesce applied, delta=' + ($out.Length - $text.Length))
