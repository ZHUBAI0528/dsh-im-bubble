# patch-dsh-im-coalesce-v4.ps1
# Add timestamp-based ordering to QQ coalesce flush (sort before join/last/addr).
$ErrorActionPreference = 'Stop'
$lib = 'C:/Users/HUAWEI/.dsh/profiles/desktop/node_modules/@xmanrui/dsh-im/lib/index.js'
Copy-Item $lib "$lib.bak-coalesce-v4" -Force
$t = [System.IO.File]::ReadAllText($lib)

$probe = 'if(!o)return;this.__cob.delete(k);if(this.#s?.aborted)return;const b=[];for(const m of o.items)'
$first = $t.IndexOf($probe)
$second = if ($first -ge 0) { $t.IndexOf($probe, $first + 1) } else { -1 }
if ($first -lt 0 -or $second -ge 0) { throw "probe not unique: first=$first second=$second" }

$sortFn = @'
function __cobSortItems(items){
  var arr = items.map(function(m, i){ return { m: m, i: i } });
  arr.sort(function(a, c){
    var ka = __cobTsKey(a.m), kc = __cobTsKey(c.m);
    if (ka !== null && kc !== null && ka !== kc) return ka - kc;
    if (ka === null && kc === null){
      var ma = __cobMidBig(a.m), mc = __cobMidBig(c.m);
      if (ma !== null && mc !== null && ma !== mc) return ma < mc ? -1 : 1;
    }
    return a.i - c.i;
  });
  return arr.map(function(e){ return e.m });
}
function __cobTsKey(m){
  var ts = m && m.timestamp;
  if (ts === undefined || ts === null) return null;
  var s = String(ts).trim();
  if (!s) return null;
  var ms = Date.parse(s);
  if (Number.isFinite(ms)) return ms;
  var n = Number(s);
  if (Number.isFinite(n) && n > 0){ return n * (n < 1e12 ? 1000 : 1); }
  return null;
}
function __cobMidBig(m){
  var mid = m && m.messageId;
  if (mid === undefined || mid === null) return null;
  var s = String(mid).trim();
  if (!/^\d{6,25}$/u.test(s)) return null;
  try { return BigInt(s); } catch { return null; }
}
'@

$replacement = 'if(!o)return;this.__cob.delete(k);if(this.#s?.aborted)return;o.items=__cobSortItems(o.items);const b=[];for(const m of o.items)'

$t = $t.Remove($first, $probe.Length).Insert($first, $replacement)
$idx = $t.IndexOf('async function Eh(n,t,o,')
if ($idx -lt 0) { throw 'Eh anchor not found' }
$t = $t.Insert($idx, $sortFn + [char]10)

[System.IO.File]::WriteAllText($lib, $t, (New-Object System.Text.UTF8Encoding($false)))
node --check $lib
if ($LASTEXITCODE -ne 0) { Copy-Item "$lib.bak-coalesce-v4" $lib -Force; throw 'syntax check failed, rolled back' }
Write-Host ('v4 ok: size=' + (Get-Item $lib).Length)