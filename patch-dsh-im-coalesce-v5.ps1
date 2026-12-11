# patch-dsh-im-coalesce-v5.ps1
# v5: messageId(BigInt) first, timestamp fallback + diagnostic dump
$ErrorActionPreference = 'Stop'
$lib = 'C:/Users/HUAWEI/.dsh/profiles/desktop/node_modules/@xmanrui/dsh-im/lib/index.js'
Copy-Item $lib "$lib.bak-coalesce-v5" -Force
$t = [System.IO.File]::ReadAllText($lib)

# 1) replace whole __cobSortItems + __cobTsKey + __cobMidBig block
$start = $t.IndexOf('function __cobSortItems')
$endAnchor = 'async function Eh(n,t,o,'
$end = $t.IndexOf($endAnchor)
if ($start -lt 0 -or $end -lt 0 -or $end -le $start) { throw "anchors not found: start=$start end=$end" }

$newHelpers = @'
function __cobSortItems(items){
  var arr = items.map(function(m, i){ return { m: m, i: i } });
  arr.sort(function(a, c){
    var ma = __cobMidBig(a.m), mc = __cobMidBig(c.m);
    if (ma !== null && mc !== null && ma !== mc) return ma < mc ? -1 : 1;
    var ka = __cobTsKey(a.m), kc = __cobTsKey(c.m);
    if (ka !== null && kc !== null && ka !== kc) return ka - kc;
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
function __cobDiag(items){
  try {
    var d = items.map(function(m, i){ return i + ':' + JSON.stringify({ ts: m && m.timestamp, mid: m && m.messageId, c: String((m && m.content) || '').slice(0, 12) }) }).join(' | ');
    require('fs').appendFileSync('C:/Users/HUAWEI/AppData/Local/Temp/dshprobe/cob-sort-diag.txt', new Date().toISOString() + ' ' + d + '\n');
  } catch { }
}
'@

$t = $t.Remove($start, $end - $start).Insert($start, $newHelpers + [char]10)

# 2) add diag call in flush right after sort
$flushProbe = 'o.items=__cobSortItems(o.items);const b=[]'
$first = $t.IndexOf($flushProbe)
$second = if ($first -ge 0) { $t.IndexOf($flushProbe, $first + 1) } else { -1 }
if ($first -lt 0 -or $second -ge 0) { throw "flush probe not unique: first=$first second=$second" }
$flushRepl = 'o.items=__cobSortItems(o.items);__cobDiag(o.items);const b=[]'
$t = $t.Remove($first, $flushProbe.Length).Insert($first, $flushRepl)

[System.IO.File]::WriteAllText($lib, $t, (New-Object System.Text.UTF8Encoding($false)))
node --check $lib
if ($LASTEXITCODE -ne 0) { Copy-Item "$lib.bak-coalesce-v5" $lib -Force; throw 'syntax check failed, rolled back' }
Write-Host ('v5 ok: size=' + (Get-Item $lib).Length)