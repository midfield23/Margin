// Margin: a small, safe markdown renderer. No DOM, no network: it returns an HTML string
// built only from escaped text, so a note can never inject markup into the page.
//
// Supported: # ## ### headings, **bold**, *italic*, `code`, ~~strike~~, - and 1. lists,
// - [ ] / - [x] checklists (each box carries data-line, the source line it toggles),
// > quotes, --- rules, fenced ``` code, [links](url) shown as text, and images written
// ![alt](margin:<id>), which are resolved by the caller through `imageUrl(id)`.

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
    s = s.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*])\*(?!\s)(.+?)\*(?!\*)/g, '$1<em>$2</em>');
    s = s.replace(/~~(.+?)~~/g, '<del>$1</del>');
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

  const TASK = /^(\s*)[-*+] \[( |x|X)\] (.*)$/;
  const BULLET = /^(\s*)[-*+] (.*)$/;
  const NUMBER = /^(\s*)\d+[.)] (.*)$/;

  /** Render a whole note. `imageUrl(id)` returns a src for an image id, or null. */
  function render(text, { imageUrl } = {}) {
    const lines = String(text ?? '').split('\n');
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

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^\s*```/.test(line)) {
        flushPara();
        closeList();
        const body = [];
        i++;
        while (i < lines.length && !/^\s*```/.test(lines[i])) body.push(lines[i++]);
        out.push(`<pre><code>${esc(body.join('\n'))}</code></pre>`);
        continue;
      }
      if (line.trim() === '') {
        flushPara();
        closeList();
        continue;
      }
      let m;
      if ((m = /^(#{1,3}) (.*)$/.exec(line))) {
        flushPara();
        closeList();
        const level = m[1].length + 2; // # -> h3: notes live in a narrow panel
        out.push(`<h${level}>${inline(m[2], imageUrl)}</h${level}>`);
      } else if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
        flushPara();
        closeList();
        out.push('<hr>');
      } else if ((m = TASK.exec(line))) {
        flushPara();
        openList('ul');
        const done = m[2] !== ' ';
        out.push(
          `<li class="task${done ? ' done' : ''}"><input type="checkbox" data-line="${i}"${done ? ' checked' : ''}><span>${inline(m[3], imageUrl)}</span></li>`,
        );
      } else if ((m = BULLET.exec(line))) {
        flushPara();
        openList('ul');
        out.push(`<li>${inline(m[2], imageUrl)}</li>`);
      } else if ((m = NUMBER.exec(line))) {
        flushPara();
        openList('ol');
        out.push(`<li>${inline(m[2], imageUrl)}</li>`);
      } else if ((m = /^> ?(.*)$/.exec(line))) {
        flushPara();
        closeList();
        out.push(`<blockquote>${inline(m[1], imageUrl)}</blockquote>`);
      } else {
        closeList();
        para.push(inline(line, imageUrl));
      }
    }
    flushPara();
    closeList();
    return out.join('');
  }

  /** Flip the checkbox on source line `index`; the text is unchanged if it is not a task. */
  function toggleTask(text, index) {
    const lines = String(text ?? '').split('\n');
    const m = TASK.exec(lines[index] ?? '');
    if (!m) return text;
    const box = m[2] === ' ' ? 'x' : ' ';
    lines[index] = lines[index].replace(/\[( |x|X)\]/, `[${box}]`);
    return lines.join('\n');
  }

  /** Open and done checklist items. */
  function taskCounts(text) {
    let open = 0;
    let done = 0;
    for (const line of String(text ?? '').split('\n')) {
      const m = TASK.exec(line);
      if (m) m[2] === ' ' ? open++ : done++;
    }
    return { open, done };
  }

  /** Ids of every image a note refers to. */
  function imageIds(text) {
    return [...String(text ?? '').matchAll(/!\[[^\]]*\]\(margin:([A-Za-z0-9_-]+)\)/g)].map((m) => m[1]);
  }

  return { render, toggleTask, taskCounts, imageIds, escape: esc };
})();

globalThis.MarginMarkdown = MarginMarkdown;
