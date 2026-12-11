# patch-dsh-im-coalesce-weixin-sort.ps1 — 微信 flush 排序（seq 主键 / create_time_ms 次键 / 到达顺序加权）
# v1 2026-11-17 由丧彪生成；幂等：已打补丁则跳过
$lib = "C:/Users/HUAWEI/.dsh/profiles/desktop/node_modules/@xmanrui/dsh-im/lib/index.js"
$t = Get-Content -LiteralPath $lib -Raw -Encoding UTF8
if ($t -match [regex]::Escape("items.forEach((it,idx)=>{it.__idx=idx})")) { Write-Output "already patched"; exit 0 }
Copy-Item -LiteralPath $lib "$lib.bak-wxsort" -Force
$old1 = 'const texts=[];for(const it of bucket.items){const x=String(it.t?.item_list?.[0]?.text_item?.text||"").trim();if(x&&!texts.includes(x))texts.push(x)}'
$new1 = 'const items=[...bucket.items];items.forEach((it,idx)=>{it.__idx=idx});items.sort((x,y)=>{const sx=Number(x.t?.seq),sy=Number(y.t?.seq);if(Number.isFinite(sx)&&Number.isFinite(sy)&&sx!==sy)return sx-sy;const tx=Number(x.t?.create_time_ms),ty=Number(y.t?.create_time_ms);if(Number.isFinite(tx)&&Number.isFinite(ty)&&tx!==ty)return tx-ty;return (x.__idx||0)-(y.__idx||0)});const texts=[];for(const it of items){const x=String(it.t?.item_list?.[0]?.text_item?.text||"").trim();if(x&&!texts.includes(x))texts.push(x)}'
$old2 = 'const lastIt=bucket.items[bucket.items.length-1];for(let i=0;i<bucket.items.length-1;i+=1){try{this.#y.delete(bucket.items[i].o)}catch{}}'
$new2 = 'const lastIt=items[items.length-1];for(let i=0;i<items.length-1;i+=1){try{this.#y.delete(items[i].o)}catch{}}'
if (-not $t.Contains($old1)) { Write-Output "old1 not found"; exit 1 }
if (-not $t.Contains($old2)) { Write-Output "old2 not found"; exit 1 }
$t = $t.Replace($old1, $new1).Replace($old2, $new2)
Set-Content -LiteralPath $lib -Value $t -Encoding UTF8 -NoNewline
node --check $lib
if ($LASTEXITCODE -ne 0) { Copy-Item "$lib.bak-wxsort" $lib -Force; Write-Output "syntax check failed, rolled back"; exit 1 }
Write-Output "wx sort ok: seq/create_time_ms ordering applied"