function __bubIsPlaceholder(n){
  const raw = String(n == null ? "" : n).trim();
  if (!raw) return true;
  const core = raw.replace(/[\s\u3000]/g, "").replace(/^[（(\[【<《“"' ]+/, "").replace(/[）)\]】>》“"' .]+$/, "");
  const set = new Set(["正文留空","正文已留空","正文为空","正文空白","留空","已留空","无内容","无正文","空","略","省略","无","空消息","正文","此处留白","留白"]);
  if (set.has(core)) return true;
  return !/[0-9A-Za-z\u4e00-\u9fff]/u.test(core);
}
function __bubParts(n){
  const text = typeof n == "string" ? n : "";
  if (!text.trim()) return [];
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const parts = [];
  let cur = "";
  const tail = /[：:，,、；;（(【\[《“‘"—–\-\/]$/u;
  const push = () => { const t = cur.trim(); if (t) parts.push(t); cur = ""; };
  for (const rawLine of lines) {
    const line = rawLine.replace(/\s+$/, "").trim();
    if (!line) { push(); continue; }
    cur = cur ? cur + "\n" + line : line;
    if (!tail.test(line)) push();
  }
  push();
  const keep = parts.filter(p => !__bubIsPlaceholder(p));
  if (!keep.length) return [];
  if (keep.length > 4) { const head = keep.slice(0, 3); head.push(keep.slice(3).join("\n")); return head; }
  return keep;
}
export {};
