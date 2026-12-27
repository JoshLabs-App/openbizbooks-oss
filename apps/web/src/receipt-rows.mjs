// 用途：把倾斜或褶皱小票的 OCR 文本框按行高与斜度重新拼回同一印刷行（mergeReceiptRows）。

/**
 * ML Kit reads a receipt column by column: "TOTAL" and "82.53" come back as two separate lines.
 * Put back together what sits at the same height on the photo, left to right, so every printed
 * row is one line again ("TOTAL 82.53"). Lines without a box stay as they are, in order.
 */
export function mergeReceiptRows(
  lines,
  boxes,
  slope = 0,
  slopes,
) {
  const level = (b) => b[1] + b[3] / 2 - (b[0] + b[2] / 2) * slope;
  const placed = lines
    .map((text, i) => ({ text, box: boxes[i] ?? null, i, own: slopes?.[i] ?? null }))
    .filter((l) => l.box !== null)
    .sort((a, b) => level(a.box) - level(b.box));

  const cx = (b) => b[0] + b[2] / 2;
  const cyOf = (b) => b[1] + b[3] / 2;

  const rows = [];
  for (const l of placed) {
    let best;
    let bestErr = Infinity;
    for (const row of rows.slice(-4)) {
      const predicted = row.ay + (cx(l.box) - row.ax) * row.tilt;
      const err = Math.abs(cyOf(l.box) - predicted);
      if (err < 0.5 * Math.max(row.h, l.box[3]) && err < bestErr) {
        best = row;
        bestErr = err;
      }
    }
    if (best) {
      best.parts.push({ text: l.text, box: l.box });
      best.h = Math.max(best.h, l.box[3]);
    } else {
      rows.push({
        parts: [{ text: l.text, box: l.box }],
        ax: cx(l.box),
        ay: cyOf(l.box),
        tilt: l.own ?? slope,
        h: l.box[3],
      });
    }
  }
  rows.sort((a, b) => a.ay - a.ax * slope - (b.ay - b.ax * slope));

  const outLines = [];
  const outBoxes = [];
  const outTilts = [];
  const outHeights = [];
  for (const row of rows) {
    const byX = [...row.parts].sort((a, b) => a.box[0] - b.box[0]);
    const first = byX[0];
    const last = byX[byX.length - 1];
    const dx = cx(last.box) - cx(first.box);
    outTilts.push(byX.length >= 2 && dx > 0.05 ? (cyOf(last.box) - cyOf(first.box)) / dx : row.tilt);
    outHeights.push(Math.min(...row.parts.map((p) => p.box[3])));
    const parts = [...row.parts].sort((a, b) => a.box[0] - b.box[0]);
    outLines.push(parts.map((p) => p.text.trim()).join("  "));
    const left = Math.min(...parts.map((p) => p.box[0]));
    const top = Math.min(...parts.map((p) => p.box[1]));
    const right = Math.max(...parts.map((p) => p.box[0] + p.box[2]));
    const bottom = Math.max(...parts.map((p) => p.box[1] + p.box[3]));
    outBoxes.push([left, top, right - left, bottom - top]);
  }
  lines.forEach((text, i) => {
    if (!boxes[i]) {
      outLines.push(text);
      outBoxes.push(null);
      outTilts.push(null);
      outHeights.push(null);
    }
  });
  return { lines: outLines, boxes: outBoxes, tilts: outTilts, heights: outHeights };
}
