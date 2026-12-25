/**
 * Test support: what a Markdown renderer reads as structure in a report.
 *
 * The report tests do not ask whether a hostile value appears in the output
 * (it must: it is what the reviewer needs to see) but whether it appears
 * where Markdown still reads it. These helpers model the three rules that
 * decide it: fenced blocks, inline code spans, and the cells of a table row.
 * Not part of the package: excluded from the build.
 */

/**
 * One line without its inline code spans: a backtick run opens a span, the
 * next run of the same length closes it, a run with no match is literal.
 */
export function outsideCode(line: string): string {
  let rest = '';
  let at = 0;
  while (at < line.length) {
    if (line[at] !== '`') {
      rest += line[at];
      at += 1;
      continue;
    }
    let end = at;
    while (line[end] === '`') end += 1;
    const fence = end - at;
    let close = -1;
    for (let scan = end; scan < line.length; scan += 1) {
      if (line[scan] !== '`') continue;
      let stop = scan;
      while (line[stop] === '`') stop += 1;
      if (stop - scan === fence) {
        close = stop;
        break;
      }
      scan = stop;
    }
    if (close === -1) {
      rest += line.slice(at, end);
      at = end;
    } else {
      at = close;
    }
  }
  return rest;
}

/**
 * The lines Markdown reads: those outside fenced blocks, without their code
 * spans. A block opens on a line of three backticks or more and closes on a
 * line holding only a run at least as long.
 */
export function prose(markdown: string): string[] {
  const read: string[] = [];
  let fence = 0;
  for (const line of markdown.split('\n')) {
    if (fence > 0) {
      const close = /^ {0,3}(`+) *$/.exec(line);
      if (close !== null && (close[1] as string).length >= fence) fence = 0;
      continue;
    }
    const open = /^ {0,3}(`{3,})[^`]*$/.exec(line);
    if (open !== null) {
      fence = (open[1] as string).length;
      continue;
    }
    read.push(outsideCode(line));
  }
  return read;
}

/**
 * The cells of a table row, split as GitHub's renderer does: a backslash
 * takes the punctuation that follows with it, a bare pipe ends the cell.
 * A row written `| a | b |` gives an empty first and last cell.
 */
export function cells(row: string): string[] {
  const out: string[] = [];
  let cell = '';
  for (let at = 0; at < row.length; at += 1) {
    const char = row[at] as string;
    const next = row[at + 1];
    if (char === '\\' && next !== undefined && /[!-/:-@[-`{-~]/.test(next)) {
      cell += char + next;
      at += 1;
    } else if (char === '|') {
      out.push(cell);
      cell = '';
    } else {
      cell += char;
    }
  }
  out.push(cell);
  return out;
}
