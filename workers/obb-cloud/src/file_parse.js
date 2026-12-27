// 用途：MCP 文件接入的确定性解析（银行 CSV 行、PDF 文本层），无 AI、无副作用。

/** 银行 CSV → import_bank_statement rows（日期/金额/描述列识别，≤100 行）。 */
export function parseBankCsvRows(text) {
  const lines = String(text || "").split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) return { error: "CSV has no data rows.", code: "CSV_PARSE_FAILED" };
  const split = (line) => {
    const out = []; let cur = ""; let q = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (q) { if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
      else if (c === '"') q = true;
      else if (c === ",") { out.push(cur.trim()); cur = ""; }
      else cur += c;
    }
    out.push(cur.trim());
    return out;
  };
  const header = split(lines[0]).map((h) => h.toLowerCase());
  const find = (re) => header.findIndex((h) => re.test(h));
  let dateI = find(/date|日期/);
  let amtI = find(/amount|金额|debit|credit/);
  let descI = find(/desc|memo|payee|merchant|摘要|说明|name/);
  const debitI = find(/debit|withdrawal|支出/);
  const creditI = find(/credit|deposit|收入/);
  const hasHeader = dateI >= 0 || amtI >= 0;
  if (!hasHeader) { dateI = 0; descI = 1; amtI = 2; }
  if (descI < 0) descI = header.findIndex((_, i) => i !== dateI && i !== amtI);
  const rows = [];
  let skipped = 0;
  for (const line of lines.slice(hasHeader ? 1 : 0)) {
    const cells = split(line);
    const rawDate = String(cells[dateI] || "").trim();
    const dm = rawDate.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/) || rawDate.match(/(\d{1,2})[-/](\d{1,2})[-/](\d{4})/);
    let date = null;
    if (dm) {
      date = dm[1].length === 4
        ? `${dm[1]}-${dm[2].padStart(2, "0")}-${dm[3].padStart(2, "0")}`
        : `${dm[3]}-${dm[1].padStart(2, "0")}-${dm[2].padStart(2, "0")}`;
    }
    let amount = null;
    const parseAmt = (s) => {
      const n = Number(String(s || "").replace(/[$,\s]/g, "").replace(/^\((.*)\)$/, "-$1"));
      return Number.isFinite(n) && n !== 0 ? n : null;
    };
    if (debitI >= 0 && creditI >= 0 && debitI !== creditI) {
      const d = parseAmt(cells[debitI]); const c = parseAmt(cells[creditI]);
      amount = c !== null ? Math.abs(c) : d !== null ? -Math.abs(d) : null;
    } else {
      amount = parseAmt(cells[amtI]);
    }
    if (!date || amount === null) { skipped++; continue; }
    rows.push({ date, amount: amount.toFixed(2), description: String(cells[descI] || "").slice(0, 120) });
    if (rows.length >= 100) break;
  }
  if (!rows.length) return { error: "No bank rows could be parsed (need date + amount columns).", code: "CSV_PARSE_FAILED" };
  const total = lines.length - (hasHeader ? 1 : 0);
  return { rows, skipped, truncated: total - skipped > rows.length ? total - skipped - rows.length : 0 };
}

/** PDF 文本层粗提取（FlateDecode 流 + Tj/TJ 字符串）；扫描版 PDF 提不出字则返回空。 */
export async function extractPdfText(bytes) {
  const raw = new TextDecoder("latin1").decode(bytes);
  const chunks = [];
  const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let m;
  while ((m = streamRe.exec(raw)) && chunks.join("").length < 20000) {
    let data = new Uint8Array([...m[1]].map((c) => c.charCodeAt(0) & 0xff));
    try {
      const ds = new DecompressionStream("deflate");
      data = new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(ds)).arrayBuffer());
    } catch { /* 未压缩流直接用 */ }
    const s = new TextDecoder("latin1").decode(data);
    for (const t of s.matchAll(/\((?:\\.|[^()\\]){1,200}\)\s*Tj/g)) {
      chunks.push(t[0].slice(1, t[0].lastIndexOf(")")).replace(/\\([()\\])/g, "$1"));
    }
    for (const t of s.matchAll(/\[((?:\((?:\\.|[^()\\])*\)|[^\]])*)\]\s*TJ/g)) {
      const parts = [...t[1].matchAll(/\((?:\\.|[^()\\])*\)/g)].map((p) => p[0].slice(1, -1).replace(/\\([()\\])/g, "$1"));
      if (parts.length) chunks.push(parts.join(""));
    }
  }
  return chunks.join("\n").slice(0, 8000);
}

