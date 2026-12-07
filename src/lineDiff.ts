/** Minimal line diff (LCS), for change counts and short inline previews. */

export type DiffLine = { op: " " | "+" | "-"; text: string };

export interface Hunk {
  header: string;
  lines: DiffLine[];
}

export interface LineDiff {
  added: number;
  removed: number;
  hunks: Hunk[];
}

/** Above this many cells the middle section is shown as a full replace instead of an LCS. */
const MAX_CELLS = 4_000_000;

function splitLines(s: string) {
  if (s === "") return [];
  const lines = s.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function diffOps(a: string[], b: string[]): DiffLine[] {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const am = a.slice(pre, a.length - suf);
  const bm = b.slice(pre, b.length - suf);
  const mid: DiffLine[] = [];
  const n = am.length;
  const m = bm.length;
  if (n * m > MAX_CELLS) {
    for (const t of am) mid.push({ op: "-", text: t });
    for (const t of bm) mid.push({ op: "+", text: t });
  } else {
    // lcs[i][j] = LCS length of am[i..] and bm[j..], flattened.
    const w = m + 1;
    const lcs = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--)
        lcs[i * w + j] = am[i] === bm[j] ? lcs[(i + 1) * w + j + 1] + 1 : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1]);
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (am[i] === bm[j]) {
        mid.push({ op: " ", text: am[i] });
        i++;
        j++;
      } else if (lcs[(i + 1) * w + j] >= lcs[i * w + j + 1]) mid.push({ op: "-", text: am[i++] });
      else mid.push({ op: "+", text: bm[j++] });
    }
    while (i < n) mid.push({ op: "-", text: am[i++] });
    while (j < m) mid.push({ op: "+", text: bm[j++] });
  }
  return [
    ...a.slice(0, pre).map((text) => ({ op: " " as const, text })),
    ...mid,
    ...a.slice(a.length - suf).map((text) => ({ op: " " as const, text })),
  ];
}

/** Diff `from` → `to`, grouped into hunks with `context` unchanged lines around each change. */
export function lineDiff(from: string, to: string, context = 2): LineDiff {
  const ops = diffOps(splitLines(from), splitLines(to));
  let added = 0;
  let removed = 0;
  for (const o of ops) {
    if (o.op === "+") added++;
    else if (o.op === "-") removed++;
  }
  // Mark the lines to keep: every change plus its context.
  const keep = new Uint8Array(ops.length);
  ops.forEach((o, k) => {
    if (o.op === " ") return;
    for (let x = Math.max(0, k - context); x <= Math.min(ops.length - 1, k + context); x++) keep[x] = 1;
  });
  const hunks: Hunk[] = [];
  let aLine = 1;
  let bLine = 1;
  let cur: { aStart: number; bStart: number; lines: DiffLine[] } | null = null;
  const close = () => {
    if (!cur) return;
    const aLen = cur.lines.filter((l) => l.op !== "+").length;
    const bLen = cur.lines.filter((l) => l.op !== "-").length;
    hunks.push({ header: `@@ -${cur.aStart},${aLen} +${cur.bStart},${bLen} @@`, lines: cur.lines });
    cur = null;
  };
  ops.forEach((o, k) => {
    if (keep[k]) {
      cur ??= { aStart: aLine, bStart: bLine, lines: [] };
      cur.lines.push(o);
    } else close();
    if (o.op !== "+") aLine++;
    if (o.op !== "-") bLine++;
  });
  close();
  return { added, removed, hunks };
}
