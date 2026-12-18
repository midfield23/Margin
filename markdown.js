// Margin: a small, safe markdown renderer. No DOM, no network: it returns an HTML string
// built only from escaped text, so a note can never inject markup into the page.
//
// Supported, with Obsidian's flavour where it differs:
//   # ## ### headings, **bold**, *italic*, `code`, ~~strike~~, ==highlight==,
//   - and 1. lists, - [ ] / - [x] checklists (each box carries data-line, the source line it
//   toggles, also inside quotes and callouts), > quotes holding any of these,
//   > [!type] Title callouts (with + or - to fold), | pipe | tables |, --- rules,
//   fenced ``` code, [links](url) and [[wiki links]] shown as text, and images written
//   ![alt](margin:<id>), which are resolved by the caller through `imageUrl(id)`.

const MarginMarkdown = (() => {
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  /** Inline markup on one already-split line. */
  function inline(src, imageUrl) {
    // Pull code spans out first so nothing inside them is formatted.
    const codes = [];
    let s = src.replace(/`([^`]+)`/g, (_, c) => {
      codes.push(c);
      return `\u0000${codes.length - 1}\u0000`;
    });
    const images = [];
    s = s.replace(/!\[([^\]]*)\]\(margin:([A-Za-z0-9_-]+)\)/g, (_, alt, id) => {
      images.push({ alt, id });
      return `\u0001${images.length - 1}\u0001`;
    });
    s = esc(s);
    // <br> is the one HTML tag let through, as in Obsidian (table cells use it for line breaks).
    // It is matched after escaping, so only the exact tag is restored, never other markup.
    // A break at the very start or end of the text is dropped: it would only add an empty line.
    // Split, then trim at the breaks, instead of one regex with \s* on both sides: that one
    // rescans long runs of spaces from every position and goes quadratic.
    const parts = s.split(/&lt;br\s*\/?&gt;/i);
    if (parts.length > 1) {
      const lines = parts.map((p, k) => {
        let t = k > 0 ? p.trimStart() : p;
        return k < parts.length - 1 ? t.trimEnd() : t;
      });
      while (lines.length > 1 && lines[0].trim() === '') lines.shift();
      while (lines.length > 1 && lines[lines.length - 1].trim() === '') lines.pop();
      s = lines.join('<br>');
    }
    s = s.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*])\*(?!\s)(.+?)\*(?!\*)/g, '$1<em>$2</em>');
    s = s.replace(/~~(.+?)~~/g, '<del>$1</del>');
    s = s.replace(/==(.+?)==/g, '<mark>$1</mark>');
    s = s.replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '<span class="link" title="$1">$2</span>');
    s = s.replace(/\[\[([^\]]+)\]\]/g, '<span class="link">$1</span>');
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '<span class="link" title="$2">$1</span>');
    s = s.replace(/\u0001(\d+)\u0001/g, (_, i) => {
      const { alt, id } = images[Number(i)];
      const url = imageUrl ? imageUrl(id) : null;
      return url
        ? `<img class="note-img" src="${esc(url)}" alt="${esc(alt)}" data-image="${esc(id)}">`
        : `<span class="missing-img">[image not found]</span>`;
    });
    s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${esc(codes[Number(i)])}</code>`);
    return s;
  }

  const QUOTE = /^\s*> ?/;
  const TASK = /^(\s*)[-*+] \[( |x|X)\] (.*)$/;
  const BULLET = /^(\s*)[-*+] (.*)$/;
  const NUMBER = /^(\s*)\d+[.)] (.*)$/;
  const CALLOUT = /^\[!([A-Za-z-]+)\]([+-])?\s*(.*)$/;
  const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

  /**
   * Where a quote starting at line `i` ends (exclusive). As in CommonMark and Obsidian, a
   * plain text line right after a quoted text line carries on the quote without its `>`
   * ("lazy continuation"); a blank line, a list, a heading, a rule, code or a table ends it.
   */
  function quoteEnd(lines, i) {
    let j = i;
    while (j < lines.length) {
      if (QUOTE.test(lines[j])) {
        j++;
        continue;
      }
      const prev = lines[j - 1].replace(QUOTE, '');
      const line = lines[j];
      const plain =
        line.trim() !== '' &&
        !/^\s*```/.test(line) &&
        !/^#{1,6} /.test(line) &&
        !/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line) &&
        !/^\s*([-*+] |\d+[.)] )/.test(line) &&
        !(line.includes('|') && j + 1 < lines.length && TABLE_RULE.test(lines[j + 1]));
      if (plain && prev.trim() !== '' && !/^\s*```/.test(prev)) j++;
      else break;
    }
    return j;
  }

  const CALLOUT_KINDS = {
    note: 'note', info: 'note', todo: 'note',
    abstract: 'abstract', summary: 'abstract', tldr: 'abstract',
    tip: 'tip', hint: 'tip', important: 'tip',
    success: 'success', check: 'success', done: 'success',
    question: 'question', help: 'question', faq: 'question',
    warning: 'warning', caution: 'warning', attention: 'warning',
    failure: 'danger', fail: 'danger', missing: 'danger', danger: 'danger', error: 'danger', bug: 'danger',
    example: 'example',
    quote: 'quote', cite: 'quote',
  };

  const cells = (line) => {
    let s = line.trim();
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
    return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
  };

  /** Render `lines`, the first of which is source line `base` of the note. */
  function block(lines, base, imageUrl) {
    const out = [];
    let list = null; // 'ul' | 'ol'
    let para = [];
    const flushPara = () => {
      if (para.length) out.push(`<p>${para.join('<br>')}</p>`);
      para = [];
    };
    const closeList = () => {
      if (list) out.push(`</${list}>`);
      list = null;
    };
    const openList = (kind) => {
      if (list !== kind) {
        closeList();
        out.push(`<${kind}>`);
        list = kind;
      }
    };
    const breakBlock = () => {
      flushPara();
      closeList();
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      let m;
      if (/^\s*```/.test(line)) {
        breakBlock();
        const body = [];
        i++;
        while (i < lines.length && !/^\s*```/.test(lines[i])) body.push(lines[i++]);
        out.push(`<pre><code>${esc(body.join('\n'))}</code></pre>`);
      } else if (line.trim() === '') {
        breakBlock();
      } else if (QUOTE.test(line)) {
        // A quote or callout: every following > line, rendered as a note of its own.
        breakBlock();
        const start = i;
        const inner = [];
        const stop = quoteEnd(lines, i);
        while (i < stop) inner.push(lines[i++].replace(QUOTE, ''));
        i--;
        const c = CALLOUT.exec(inner[0].trim());
        if (c) {
          const type = c[1].toLowerCase();
          const kind = CALLOUT_KINDS[type] ?? 'note';
          const title = c[3].trim() ? inline(c[3].trim(), imageUrl) : esc(type.charAt(0).toUpperCase() + type.slice(1));
          const body = block(inner.slice(1), base + start + 1, imageUrl);
          const tag = c[2] ? 'details' : 'div';
          out.push(
            `<${tag} class="callout callout-${kind}"${c[2] === '+' ? ' open' : ''}>` +
              `<${c[2] ? 'summary' : 'div'} class="callout-title">${title}</${c[2] ? 'summary' : 'div'}>` +
              (body ? `<div class="callout-body">${body}</div>` : '') +
              `</${tag}>`,
          );
        } else {
          out.push(`<blockquote>${block(inner, base + start, imageUrl)}</blockquote>`);
        }
      } else if (line.includes('|') && i + 1 < lines.length && TABLE_RULE.test(lines[i + 1]) && lines[i + 1].includes('-')) {
        breakBlock();
        // The table, its rows and cells carry their source line and column, for editTable.
        const top = base + i;
        const head = cells(line);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') rows.push(cells(lines[i++]));
        i--;
        const td = (tag, c, k) => `<${tag} data-col="${k}">${inline(c, imageUrl)}</${tag}>`;
        out.push(
          `<div class="table" data-table="${top}" data-cols="${head.length}"><table>` +
            `<thead><tr data-line="${top}">${head.map((c, k) => td('th', c, k)).join('')}</tr></thead>` +
            `<tbody>${rows.map((r, n) => `<tr data-line="${top + 2 + n}">${head.map((_, k) => td('td', r[k] ?? '', k)).join('')}</tr>`).join('')}</tbody></table></div>`,
        );
      } else if ((m = /^(#{1,6}) (.*)$/.exec(line))) {
        breakBlock();
        const level = Math.min(m[1].length + 2, 6); // # -> h3: notes live in a narrow panel
        out.push(`<h${level}>${inline(m[2], imageUrl)}</h${level}>`);
      } else if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
        breakBlock();
        out.push('<hr>');
      } else if ((m = TASK.exec(line))) {
        flushPara();
        openList('ul');
        const done = m[2] !== ' ';
        out.push(
          `<li class="task${done ? ' done' : ''}" data-line="${base + i}"><input type="checkbox" data-line="${base + i}"${done ? ' checked' : ''}><span>${inline(m[3], imageUrl)}</span></li>`,
        );
      } else if ((m = BULLET.exec(line))) {
        flushPara();
        openList('ul');
        out.push(`<li data-line="${base + i}"${m[1].length >= 2 ? ' class="sub"' : ''}>${inline(m[2], imageUrl)}</li>`);
      } else if ((m = NUMBER.exec(line))) {
        flushPara();
        openList('ol');
        out.push(`<li data-line="${base + i}">${inline(m[2], imageUrl)}</li>`);
      } else {
        closeList();
        para.push(inline(line, imageUrl));
      }
    }
    breakBlock();
    return out.join('');
  }

  /** Render a whole note. `imageUrl(id)` returns a src for an image id, or null. */
  /** Notes pasted from Windows or older Macs can carry \r; lines are counted the same. */
  const linesOf = (text) => String(text ?? '').replace(/\r\n?/g, '\n').split('\n');

  function render(text, { imageUrl } = {}) {
    return block(linesOf(text), 0, imageUrl);
  }

  /** Render source lines `start`..`end` (inclusive) of a note; checkboxes keep their line. */
  function renderRange(text, start, end, { imageUrl } = {}) {
    return block(linesOf(text).slice(start, end + 1), start, imageUrl);
  }

  const FENCE = /^\s*```/;
  const LIST = /^\s*([-*+] |\d+[.)] )/;
  const HR = /^\s*(-{3,}|\*{3,}|_{3,})\s*$/;
  function kindOf(lines, i) {
    const line = lines[i];
    if (FENCE.test(line)) return 'code';
    if (line.trim() === '') return 'blank';
    if (QUOTE.test(line)) return 'quote';
    if (line.includes('|') && i + 1 < lines.length && TABLE_RULE.test(lines[i + 1]) && lines[i + 1].includes('-')) return 'table';
    if (/^#{1,6} /.test(line)) return 'heading';
    if (HR.test(line)) return 'rule';
    if (LIST.test(line)) return 'list';
    return 'paragraph';
  }

  /**
   * The note's blocks, as the renderer sees them: `[{ start, end, kind }]`, line indices
   * inclusive, blank lines between them left out. Each block can be shown and edited alone.
   */
  function blocks(text) {
    const lines = linesOf(text);
    const out = [];
    let i = 0;
    while (i < lines.length) {
      const kind = kindOf(lines, i);
      if (kind === 'blank') {
        i++;
        continue;
      }
      const start = i;
      if (kind === 'code') {
        i++;
        while (i < lines.length && !FENCE.test(lines[i])) i++;
        i = Math.min(i, lines.length - 1) + 1;
      } else if (kind === 'quote') {
        i = quoteEnd(lines, i);
      } else if (kind === 'table') {
        i += 2;
        while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') i++;
      } else if (kind === 'heading' || kind === 'rule') {
        i++;
      } else {
        while (i < lines.length && kindOf(lines, i) === kind) i++;
      }
      out.push({ start, end: i - 1, kind });
    }
    return out;
  }

  /** A task line, also inside quotes: [prefix, box]. */
  const TASK_ANY = /^((?:\s*>)*\s*[-*+] \[)( |x|X)(\] )/; // one way to read each > and space, so no runaway backtracking

  /** Flip the checkbox on source line `index`; the text is unchanged if it is not a task. */
  function toggleTask(text, index) {
    const lines = String(text ?? '').split('\n');
    const m = TASK_ANY.exec(lines[index] ?? '');
    if (!m) return text;
    lines[index] = lines[index].replace(TASK_ANY, `$1${m[2] === ' ' ? 'x' : ' '}$3`);
    return lines.join('\n');
  }

  /** Open and done checklist items. */
  function taskCounts(text) {
    let open = 0;
    let done = 0;
    for (const line of String(text ?? '').split('\n')) {
      const m = TASK_ANY.exec(line);
      if (m) m[2] === ' ' ? open++ : done++;
    }
    return { open, done };
  }

  /** Ids of every image a note refers to. */
  function imageIds(text) {
    return [...String(text ?? '').matchAll(/!\[[^\]]*\]\(margin:([A-Za-z0-9_-]+)\)/g)].map((m) => m[1]);
  }

  // ---- table edits -------------------------------------------------------------------
  //
  // Rows and columns are added and removed on the note's source, as toggleTask does for
  // checkboxes. Only the lines that change are rewritten, as `| a | b |`; a table inside a
  // quote or callout keeps its `>` marks.

  /** A line's quote marks ("> > "). Each repeat must eat a >, so no runaway backtracking. */
  const QUOTE_MARKS = /^(?:[ \t]*>[ ]?)*/;
  const quoteMarks = (line) => QUOTE_MARKS.exec(line)[0];
  const depthOf = (marks) => marks.split('>').length - 1;
  /** A row's cells as written, escaped pipes kept, so the row can be put back together. */
  const rawCells = (s) => {
    s = s.trim();
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
    return s.split(/(?<!\\)\|/).map((c) => c.trim());
  };
  const rowLine = (marks, cs) => `${marks}| ${cs.join(' | ')} |`.replace(/ +$/, '');

  /**
   * The table whose header is source line `top`: { marks, rows } with rows the source lines
   * of the header, the rule and each body row, in order. null if no table starts there.
   */
  function tableAt(lines, top) {
    const head = lines[top];
    const rule = lines[top + 1];
    if (head === undefined || rule === undefined) return null;
    const marks = quoteMarks(head);
    const body = (l) => l.slice(quoteMarks(l).length);
    if (!body(head).includes('|') || !TABLE_RULE.test(body(rule)) || !body(rule).includes('-')) return null;
    const depth = depthOf(marks);
    const rows = [top, top + 1];
    for (let i = top + 2; i < lines.length; i++) {
      const m = quoteMarks(lines[i]);
      const d = depthOf(m);
      // A row without its > marks still belongs to the quote (lazy continuation).
      if ((d !== depth && d !== 0) || !body(lines[i]).includes('|') || body(lines[i]).trim() === '') break;
      rows.push(i);
    }
    return { marks, rows };
  }

  /**
   * Add or remove a row or column of the table whose header is source line `top`.
   * op: 'rowAbove' | 'rowBelow' | 'deleteRow' (at: a row's source line), or
   *     'colLeft' | 'colRight' | 'deleteCol' (at: a column, from 0).
   * A new row goes below the header whether asked above or below it; the header row and a
   * table's last column cannot be removed. Anything else returns the text unchanged.
   */
  function editTable(text, top, op, at) {
    const lines = String(text ?? '').split('\n');
    const t = tableAt(lines, top);
    if (!t) return text;
    const ruleLine = top + 1;
    const width = rawCells(lines[top].slice(t.marks.length)).length;
    const parse = (i) => {
      const marks = quoteMarks(lines[i]);
      return { marks: marks || (depthOf(t.marks) ? t.marks : ''), cs: rawCells(lines[i].slice(marks.length)) };
    };

    if (op === 'rowAbove' || op === 'rowBelow') {
      if (!t.rows.includes(at)) return text;
      const after = at <= ruleLine ? ruleLine : op === 'rowAbove' ? at - 1 : at;
      lines.splice(after + 1, 0, rowLine(t.marks, Array(width).fill('')));
      return lines.join('\n');
    }
    if (op === 'deleteRow') {
      if (!t.rows.includes(at) || at <= ruleLine) return text;
      lines.splice(at, 1);
      return lines.join('\n');
    }
    if (op === 'colLeft' || op === 'colRight' || op === 'deleteCol') {
      if (!Number.isInteger(at) || at < 0 || at >= width) return text;
      if (op === 'deleteCol' && width < 2) return text;
      const k = op === 'colRight' ? at + 1 : at;
      for (const i of t.rows) {
        const { marks, cs } = parse(i);
        if (op === 'deleteCol') {
          if (k >= cs.length) continue; // a short row has nothing there
          cs.splice(k, 1);
        } else {
          while (cs.length < k) cs.push(i === ruleLine ? '---' : '');
          cs.splice(k, 0, i === ruleLine ? '---' : '');
        }
        lines[i] = rowLine(marks, cs);
      }
      return lines.join('\n');
    }
    return text;
  }

  return { render, renderRange, blocks, toggleTask, taskCounts, imageIds, editTable, escape: esc };
})();

globalThis.MarginMarkdown = MarginMarkdown;
