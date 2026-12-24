interface Change {
  oldStart: number;
  newStart: number;
  removed: number;
  added: number;
}

function changes(a: string[], b: string[]): Change[] {
  let start = 0;
  let endA = a.length;
  let endB = b.length;
  while (start < endA && a[start] === b[start]) start++;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const n = endA - start;
  const m = endB - start;
  if (!n && !m) return [];
  if (!n || !m || n + m > 1500) {
    return [{ oldStart: start, newStart: start, removed: n, added: m }];
  }

  // Suffix LCS lengths. Only allocate the matrix for the unmatched middle.
  const width = m + 1;
  const lengths = new Uint16Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const k = i * width + j;
      lengths[k] = a[start + i] === b[start + j]
        ? 1 + lengths[k + width + 1]!
        : Math.max(lengths[k + width]!, lengths[k + 1]!);
    }
  }

  const result: Change[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[start + i] === b[start + j]) {
      i++;
      j++;
      continue;
    }
    const oldStart = i;
    const newStart = j;
    while ((i < n || j < m) && (i === n || j === m || a[start + i] !== b[start + j])) {
      const k = i * width + j;
      if (j === m || (i < n && lengths[k + width]! >= lengths[k + 1]!)) i++;
      else j++;
    }
    result.push({
      oldStart: start + oldStart,
      newStart: start + newStart,
      removed: i - oldStart,
      added: j - newStart,
    });
  }
  return result;
}

function countLines(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') count++;
  }
  return count + Number(text.length > 0 && !text.endsWith('\n'));
}

function range(start: number, end: number): string {
  return `${start === end ? start : start + 1},${end - start}`;
}

// Work with character offsets for huge inputs, avoiding arrays of individual lines.
function largeDiff(header: string, before: string, after: string, context: number) {
  let pos = 0;
  let start = 0;
  let prefixLines = 0;
  while (pos < before.length && before[pos] === after[pos]) {
    if (before[pos++] === '\n') {
      start = pos;
      prefixLines++;
    }
  }

  let oldEnd = before.length;
  let newEnd = after.length;
  let i = oldEnd;
  let j = newEnd;
  while (i > start && j > start && before[i - 1] === after[j - 1]) {
    i--;
    j--;
    if ((i === start || before[i - 1] === '\n') && (j === start || after[j - 1] === '\n')) {
      oldEnd = i;
      newEnd = j;
    }
  }

  const left = Math.min(context, prefixLines);
  let from = start;
  for (let n = 0; n < left; n++) {
    from = from <= 1 ? 0 : before.lastIndexOf('\n', from - 2) + 1;
  }
  let to = oldEnd;
  let right = 0;
  while (right < context && to < before.length) {
    const newline = before.indexOf('\n', to);
    to = newline < 0 ? before.length : newline + 1;
    right++;
  }

  const deleted = before.slice(start, oldEnd);
  const inserted = after.slice(start, newEnd);
  const removed = countLines(deleted);
  const added = countLines(inserted);
  const span = (length: number) => range(prefixLines - left, prefixLines + length + right);
  function block(prefix: string, text: string): string {
    if (!text) return '';
    const complete = text.endsWith('\n');
    const body = complete ? text.slice(0, -1) : text;
    return prefix + body.replaceAll('\n', '\n' + prefix) + '\n'
      + (complete ? '' : '\\ No newline at end of file\n');
  }
  const diffText = header + `\n@@ -${span(removed)} +${span(added)} @@\n`
    + block(' ', before.slice(from, start))
    + block('-', deleted)
    + block('+', inserted)
    + block(' ', before.slice(oldEnd, to));
  return { diffText, added, removed };
}

export function buildUnifiedDiff(relPath: string, before: string, after: string, contextLines = 3) {
  if (before === after) return { diffText: '', added: 0, removed: 0 };
  const context = Math.max(0, Math.floor(contextLines));
  const header = `--- a/${relPath}\n+++ b/${relPath}`;
  if (before.length + after.length > 256 * 1024) {
    return largeDiff(header, before, after, context);
  }
  const a = before.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const b = after.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const edits = changes(a, b);
  const lines = [header];
  let added = 0;
  let removed = 0;

  function emit(prefix: string, source: string[], start: number, end: number): void {
    for (let i = start; i < end; i++) {
      const line = source[i]!;
      lines.push(prefix + line.replace(/\n$/, ''));
      if (!line.endsWith('\n')) lines.push('\\ No newline at end of file');
    }
  }

  for (let index = 0; index < edits.length;) {
    const first = edits[index]!;
    const left = Math.min(first.oldStart, context);
    let cursor = first.oldStart - left;
    let last = index;
    while (last + 1 < edits.length
      && edits[last + 1]!.oldStart - edits[last]!.oldStart - edits[last]!.removed <= 2 * context) {
      last++;
    }
    const tail = edits[last]!;
    const endA = Math.min(a.length, tail.oldStart + tail.removed + context);
    const endB = Math.min(b.length, tail.newStart + tail.added + context);
    lines.push(`@@ -${range(cursor, endA)} +${range(first.newStart - left, endB)} @@`);
    for (; index <= last; index++) {
      const edit = edits[index]!;
      emit(' ', a, cursor, edit.oldStart);
      cursor = edit.oldStart + edit.removed;
      emit('-', a, edit.oldStart, cursor);
      emit('+', b, edit.newStart, edit.newStart + edit.added);
      removed += edit.removed;
      added += edit.added;
    }
    emit(' ', a, cursor, endA);
  }
  return { diffText: lines.join('\n') + '\n', added, removed };
}
