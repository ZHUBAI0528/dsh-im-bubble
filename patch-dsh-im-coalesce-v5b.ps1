# patch-dsh-im-coalesce-v5b.ps1
# v5b: diag at wrapper entry and _core entry
$ErrorActionPreference = 'Stop'
$lib = 'C:/Users/HUAWEI/.dsh/profiles/desktop/node_modules/@xmanrui/dsh-im/lib/index.js'
Copy-Item $lib "$lib.bak-coalesce-v5b" -Force
$t = [System.IO.File]::ReadAllText($lib)

# wrapper entry diag
$p1 = 'globalThis.__cobV3=1;'
$r1 = 'globalThis.__cobV3=1;__cobDiag([Object.assign({},t,{content:"W:"+String(t.content||"").slice(0,8)})]);'
$i1 = $t.IndexOf($p1)
if ($i1 -lt 0 -or $t.IndexOf($p1, $i1 + 1) -ge 0) { throw "p1 not unique: $i1" }
$t = $t.Remove($i1, $p1.Length).Insert($i1, $r1)

# _core entry diag
$p2 = '#_core(t){if(this.#s?.aborted)return Promise.resolve();'
$r2 = '#_core(t){if(this.#s?.aborted)return Promise.resolve();try{require("fs").appendFileSync("C:/Users/HUAWEI/AppData/Local/Temp/dshprobe/cob-core-diag.txt", new Date().toISOString()+" kind="+(t&&t.kind)+" mid="+(t&&t.messageId)+" ts="+(t&&t.timestamp)+" c="+String((t&&t.content)||"").slice(0,8)+"\n")}catch{ }'
$i2 = $t.IndexOf($p2)
if ($i2 -lt 0 -or $t.IndexOf($p2, $i2 + 1) -ge 0) { throw "p2 not unique: $i2" }
$t = $t.Remove($i2, $p2.Length).Insert($i2, $r2)

[System.IO.File]::WriteAllText($lib, $t, (New-Object System.Text.UTF8Encoding($false)))
node --check $lib
if ($LASTEXITCODE -ne 0) { Copy-Item "$lib.bak-coalesce-v5b" $lib -Force; throw 'syntax check failed, rolled back' }
Write-Host ('v5b ok: size=' + (Get-Item $lib).Length)