/** Pure parse of `git diff -U0 --no-renames --no-color` output.
 *  Map<path, { lines, addedLines, removedLines }>; the new-file counter starts at the `+c` of
 *  each `@@ -a[,b] +c[,d] @@` header and advances on '+' and ' ' lines only. */
export function parseUnifiedDiff(text) {
  const out = new Map();
  let current = null;
  let inHunk = false;
  let next = 0;
  for (const l of text.split('\n')) {
    const header = /^diff --git a\/(.+) b\/\1$/.exec(l);
    if (header) {
      current = header[1];
      inHunk = false;
      out.set(current, { lines: [], addedLines: [], removedLines: [] });
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (hunk) {
      inHunk = true;
      next = Number(hunk[1]);
    } else if (inHunk && current) {
      const rec = out.get(current);
      if (l.startsWith('+')) {
        rec.lines.push(l.slice(1));
        rec.addedLines.push({ line: next, text: l.slice(1) });
        next += 1;
      } else if (l.startsWith('-')) {
        rec.lines.push(l.slice(1));
        rec.removedLines.push(l.slice(1));
      } else if (l.startsWith(' ')) next += 1;
    }
  }
  return out;
}
