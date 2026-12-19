// Margin: DOM wiring. Connects to LUNA, follows the focused session, and renders the pads
// logic.js computes. Every listener returned by onChange is kept so it can be released when
// the session changes.

const $ = (id) => document.getElementById(id);
const SAVE_DELAY_MS = 400;
const PREFS_KEY = `${Margin.ID}.view`;
/** Text size steps, as a fraction of LUNA's own size. ⋯ › Text size moves one step at a time. */
const TEXT_SIZES = [0.85, 1, 1.15, 1.3, 1.5, 1.75, 2];

let luna;
let session;
let releases = [];
let channelReleases = [];
const channelWatches = new Map(); // channel id -> release of its wire subscription
const pads = new Map(); // note id -> pad
const pending = new Map(); // note id -> { timer, session, text }: typed, not yet saved
const folding = new Map(); // note id -> collapsed: clicked, not yet saved
let saving = Promise.resolve();
let view = loadView();
let diagOpen = false;

// ---- small helpers ----------------------------------------------------------------------

function loadView() {
  try {
    const v = JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}');
    return {
      mode: ['selected', 'noted', 'all'].includes(v.mode) ? v.mode : 'selected',
      mixOpen: v.mixOpen !== false,
      textSize: TEXT_SIZES.includes(v.textSize) ? v.textSize : 1,
    };
  } catch {
    return { mode: 'selected', mixOpen: true, textSize: 1 };
  }
}

/** Scales every font in the page at once (index.html writes its sizes in --u). */
function applyTextSize() {
  document.documentElement.style.setProperty('--ui', String(view.textSize));
  const i = TEXT_SIZES.indexOf(view.textSize);
  $('size-value').textContent = `${Math.round(view.textSize * 100)}%`;
  document.querySelector('#menu [data-size="-1"]').disabled = i <= 0;
  document.querySelector('#menu [data-size="1"]').disabled = i >= TEXT_SIZES.length - 1;
}

function stepTextSize(step) {
  const i = TEXT_SIZES.indexOf(view.textSize);
  const next = step === 0 ? 1 : TEXT_SIZES[Math.max(0, Math.min(TEXT_SIZES.length - 1, i + step))];
  if (next === view.textSize) return;
  view.textSize = next;
  saveView();
  applyTextSize();
  // Open editors grow with their text.
  for (const pad of pads.values()) if (pad.editor) fitHeight(pad.editor.ta);
}

function saveView() {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(view));
  } catch {
    /* storage is a convenience only */
  }
}

const releaseAll = (list) => {
  for (const u of list) u();
  list.length = 0;
};

let toastTimer;
function toast(message, kind = 'error') {
  const el = $('toast');
  el.textContent = message;
  el.className = kind === 'info' ? 'info' : '';
  el.hidden = !message;
  clearTimeout(toastTimer);
  if (message && kind === 'info') toastTimer = setTimeout(() => (el.hidden = true), 2500);
  el.onclick = () => (el.hidden = true);
}

function ago(ms) {
  if (!ms) return '';
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)}d`;
  return new Date(ms).toLocaleDateString();
}

const BADGE = { track: '', bus: 'BUS', folder: 'FOLDER', master: 'MASTER', mix: 'MIX' };

/** Show any error on screen: inside LUNA there is no console to read. */
function reportError(where, e) {
  // WebKit (LUNA's web view) leaves the message out of error.stack, so show both.
  const message = e?.message ?? String(e);
  const stack = String(e?.stack ?? '')
    .split('\n')
    .filter((l) => l && !(message && l.includes(message)))
    .slice(0, 4)
    .map((l) => l.replace(/[a-z-]+:\/\/[^/]+\//g, '')); // ua-content://<id>/main.js:1:2 → main.js:1:2
  console.error(where, e);
  toast(`Margin error (${where}): ${[message, ...stack].join(' ⟶ ')}`);
}
window.addEventListener('error', (e) => reportError('page', e.error ?? e.message));
window.addEventListener('unhandledrejection', (e) => reportError('async', e.reason));

// ---- saving -----------------------------------------------------------------------------

/** Run saves one after another, so a later edit never lands before an earlier one. */
function enqueue(job) {
  saving = saving.then(job).then(
    () => {},
    (e) => toast(`Could not save: ${e.message ?? e}`),
  );
  return saving;
}

function saveNow(id) {
  const entry = pending.get(id);
  if (!entry) return saving;
  clearTimeout(entry.timer);
  pending.delete(id);
  return enqueue(async () => {
    try {
      await Margin.setText(entry.session, id, entry.text);
    } catch (e) {
      // Keep the text so it is saved again after reconnecting, unless a newer edit replaced it.
      if (!pending.has(id)) pending.set(id, { ...entry, timer: null });
      throw new Error(`${e.message ?? e}. The note is kept and will be saved after reconnecting.`);
    }
  });
}

function saveSoon(id, text) {
  clearTimeout(pending.get(id)?.timer);
  pending.set(id, { session, text, timer: setTimeout(() => saveNow(id), SAVE_DELAY_MS) });
}

function saveAllNow() {
  for (const id of [...pending.keys()]) saveNow(id);
  return saving;
}

function setCollapsed(id, collapsed) {
  const pad = pads.get(id);
  if (pad) pad.el.classList.toggle('collapsed', collapsed);
  if (id === Margin.MIX_ID) {
    view.mixOpen = !collapsed;
    saveView();
  }
  folding.set(id, collapsed);
  const bound = session;
  return enqueue(() => Margin.setCollapsed(bound, id, collapsed)).then(() => {
    if (folding.get(id) === collapsed) folding.delete(id);
  });
}

// ---- images -----------------------------------------------------------------------------

function loadImage(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => resolve({ img, url });
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('That file is not an image LUNA can show'));
    };
    img.src = url;
  });
}

/** Scale an image to fit Margin's limits and encode it as a JPEG data URL. */
async function shrinkImage(blob) {
  const { img, url } = await loadImage(blob);
  try {
    let edge = Math.min(Margin.IMAGE_MAX_EDGE, Math.max(img.naturalWidth, img.naturalHeight));
    for (let attempt = 0; attempt < 8; attempt++) {
      const scale = edge / Math.max(img.naturalWidth, img.naturalHeight);
      const w = Math.max(1, Math.round(img.naturalWidth * scale));
      const h = Math.max(1, Math.round(img.naturalHeight * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const g = canvas.getContext('2d');
      g.fillStyle = '#1c1d1f'; // transparent areas come out dark, not black
      g.fillRect(0, 0, w, h);
      g.drawImage(img, 0, 0, w, h);
      for (const q of [0.86, 0.72]) {
        const data = canvas.toDataURL('image/jpeg', q);
        if (data.length <= Margin.IMAGE_MAX_BYTES) return data;
      }
      edge = Math.round(edge * 0.75);
    }
    throw new Error('Could not make that image small enough to store');
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Store image files and put their markdown where the user is typing, or at the end. */
async function addImages(id, files) {
  const pad = pads.get(id);
  if (!pad) return;
  const bound = session;
  const snippets = [];
  for (const file of files) {
    if (!file.type.startsWith('image/')) continue;
    try {
      const data = await shrinkImage(file);
      const imageId = await Margin.addImage(bound, id, data);
      snippets.push(Margin.imageMarkdown(imageId, (file.name || 'image').replace(/\.[^.]+$/, '').replace(/[[\]]/g, '')));
    } catch (e) {
      toast(e.message ?? String(e));
    }
  }
  if (!snippets.length || session !== bound) return;
  const ta = pad.editor?.ta;
  if (ta) {
    const at = ta.selectionStart;
    const before = ta.value.slice(0, at);
    const insert = `${before && !before.endsWith('\n') ? '\n' : ''}${snippets.join('\n')}\n`;
    ta.setRangeText(insert, at, ta.selectionEnd, 'end');
    ta.dispatchEvent(new Event('input'));
  } else {
    setText(pad, `${pad.text.trimEnd()}${pad.text.trim() ? '\n\n' : ''}${snippets.join('\n')}`);
    saveNow(id);
    paintRendered(pad);
  }
}

// ---- pads -------------------------------------------------------------------------------
//
// A pad shows its note as a column of blocks (MarginMarkdown.blocks: a paragraph, a list, a
// quote or callout, a table...). Clicking a block swaps just that block for a textarea with
// its Markdown, as Obsidian's live preview does; every other block stays formatted. The
// arrow keys move between blocks. "Edit as Markdown" opens the whole note in one textarea.
// pad.text is the note as the user has it now; pad.editor the open textarea, if any:
// { ta, start, end, whole } with start..end the source lines it holds.

function fitHeight(textarea) {
  textarea.style.height = 'auto';
  textarea.style.height = `${textarea.scrollHeight + 2}px`;
}

function setText(pad, text) {
  pad.text = text;
  saveSoon(pad.id, text);
  paintHeader(pad);
}

function paintHeader(pad) {
  pad.preview.textContent = Margin.preview(pad.text);
  const { open, done } = MarginMarkdown.taskCounts(pad.text);
  pad.tasks.hidden = open + done === 0;
  pad.tasks.textContent = `☐ ${done}/${open + done}`;
  pad.tasks.className = `tasks ${open ? 'open' : 'done'}`;
}

function paintRendered(pad) {
  paintHeader(pad);
  if (pad.editor) return; // never repaint under the user's caret
  const text = pad.text;
  const parts = MarginMarkdown.blocks(text);
  if (!parts.length) {
    pad.rendered.innerHTML = `<div class="blk placeholder">${pad.id === Margin.MIX_ID ? 'Notes for the whole mix…' : 'Add a note…'}</div>`;
    return;
  }
  const imageUrl = (imageId) => Margin.imageUrl(session, imageId);
  pad.rendered.innerHTML = parts
    .map((b) => `<div class="blk blk-${b.kind}" data-start="${b.start}" data-end="${b.end}">${MarginMarkdown.renderRange(text, b.start, b.end, { imageUrl })}</div>`)
    .join('');
  for (const t of pad.rendered.querySelectorAll('.table[data-table]')) t.insertAdjacentHTML('afterend', TABLE_TOOLS);
}

// ---- tables -----------------------------------------------------------------------------
//
// Under each table, + Row and + Column add to its end; right-clicking a cell offers to add
// or remove that cell's row or column. MarginMarkdown.editTable rewrites the note's source.
// A deletion can be undone from the toast, since notes are kept out of LUNA's undo.

const TABLE_TOOLS =
  '<div class="table-tools" title="Right-click a cell to insert or delete its row or column">' +
  '<button type="button" data-op="rowBelow">+ Row</button><button type="button" data-op="colRight">+ Column</button></div>';

/**
 * Source line `n` as drawn on screen, as it is in the note now: lines after an open block
 * move by however many lines that block gained or lost since the screen was drawn.
 */
function liveLine(pad, n) {
  const ed = pad.editor;
  return ed && !ed.whole && n > ed.start ? n + (ed.end - ed.origEnd) : n;
}

function editTable(pad, top, op, at) {
  finishEditing(pad, { repaint: false });
  const before = pad.text;
  const after = MarginMarkdown.editTable(before, top, op, at);
  if (after === before) return paintRendered(pad);
  setText(pad, after);
  saveNow(pad.id);
  paintRendered(pad);
  if (op === 'deleteRow' || op === 'deleteCol') {
    undoToast(op === 'deleteRow' ? 'Row deleted' : 'Column deleted', () => {
      if (pad.text !== after) return; // the note has changed since: undoing would lose that
      finishEditing(pad, { repaint: false });
      setText(pad, before);
      saveNow(pad.id);
      paintRendered(pad);
    });
  }
}

function undoToast(message, undo) {
  toast(message, 'info');
  const el = $('toast');
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'undo';
  button.textContent = 'Undo';
  button.onclick = (e) => {
    e.stopPropagation();
    el.hidden = true;
    undo();
  };
  el.append(' ', button);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 6000);
}

/** The table menu's target: { pad, top, line, col }, set when it opens. */
let tableTarget = null;

function showTableMenu(pad, cell, x, y) {
  const table = cell.closest('.table[data-table]');
  const top = liveLine(pad, Number(table.dataset.table));
  const line = liveLine(pad, Number(cell.closest('tr').dataset.line));
  tableTarget = { pad, top, line, col: Number(cell.dataset.col) };
  const menu = $('table-menu');
  menu.querySelector('[data-op=deleteRow]').disabled = cell.tagName === 'TH';
  menu.querySelector('[data-op=deleteCol]').disabled = Number(table.dataset.cols) < 2;
  menu.hidden = false;
  // Keep it on screen in a narrow panel.
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(x, innerWidth - r.width - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, innerHeight - r.height - 4))}px`;
  menu.querySelector('button:not(:disabled)')?.focus();
}

function hideTableMenu() {
  $('table-menu').hidden = true;
  tableTarget = null;
}

function wireTableMenu() {
  const menu = $('table-menu');
  menu.onmousedown = (e) => e.preventDefault(); // keep focus, and any open block, where it is
  menu.onclick = (e) => {
    const op = e.target.closest('button')?.dataset.op;
    const t = tableTarget;
    if (!op || !t || e.target.disabled) return;
    hideTableMenu();
    editTable(t.pad, t.top, op, op.startsWith('row') || op === 'deleteRow' ? t.line : t.col);
  };
  document.addEventListener('mousedown', (e) => {
    if (!menu.hidden && !menu.contains(e.target)) hideTableMenu();
  });
  document.addEventListener('scroll', () => hideTableMenu(), true);
  // Escape is LUNA's key: claim it only while the menu is open, and only inside it.
  menu.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !e.isComposing) {
      e.preventDefault();
      e.stopPropagation();
      hideTableMenu();
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const items = [...menu.querySelectorAll('button:not(:disabled)')];
      const k = items.indexOf(document.activeElement);
      items[(k + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus();
    }
  });
}

/** Close the open textarea, if any, and show the note formatted. */
function finishEditing(pad, { repaint = true, tidy = true } = {}) {
  const ed = pad.editor;
  if (!ed) return;
  pad.editor = null;
  pad.el.classList.remove('editing', 'source');
  ed.ta.onblur = null;
  ed.ta.remove();
  // Blank lines left at the end of a note mean nothing; drop them.
  const trimmed = pad.text.replace(/\s+$/, '');
  if (tidy && trimmed !== pad.text) setText(pad, trimmed);
  saveNow(pad.id);
  if (repaint) paintRendered(pad);
}

/**
 * Open lines start..end of the note for editing, in place of their block. `caret` is
 * 'start', 'end' or a source line whose end the caret goes to.
 */
function editLines(pad, start, end, caret = 'end', { whole = false } = {}) {
  finishEditing(pad, { repaint: false, tidy: false });
  paintRendered(pad);
  const lines = pad.text.split('\n');
  const ta = document.createElement('textarea');
  ta.className = whole ? 'whole' : 'blk-edit';
  ta.spellcheck = true;
  ta.placeholder = whole ? 'Markdown' : 'Type here. **bold**, - [ ] to-do, # heading, > [!tip] callout';
  ta.value = lines.slice(start, end + 1).join('\n');
  const ed = { ta, start, end, origEnd: end, whole };
  pad.editor = ed;
  pad.el.classList.add('editing');
  pad.el.classList.toggle('source', whole);

  // Put the textarea where its block was.
  const blockEl = whole ? null : pad.rendered.querySelector(`.blk[data-start="${start}"]`);
  if (whole) {
    pad.rendered.innerHTML = '';
    pad.rendered.appendChild(ta);
  } else if (blockEl) {
    blockEl.replaceWith(ta);
  } else {
    // A new block: after the block that ends just before it, or at the end.
    const prev = [...pad.rendered.querySelectorAll('.blk[data-end]')].filter((b) => Number(b.dataset.end) < start).pop();
    pad.rendered.querySelector('.placeholder')?.remove();
    if (prev) prev.after(ta);
    else pad.rendered.prepend(ta);
  }
  fitHeight(ta);
  ta.focus();
  if (caret === 'start') ta.selectionStart = ta.selectionEnd = 0;
  else if (typeof caret === 'number') {
    const upTo = lines.slice(start, Math.min(Math.max(caret, start), end) + 1).join('\n').length;
    ta.selectionStart = ta.selectionEnd = upTo;
  } else ta.selectionStart = ta.selectionEnd = ta.value.length;

  ta.oninput = () => {
    const all = pad.text.split('\n');
    const mine = ta.value.split('\n');
    all.splice(ed.start, ed.end - ed.start + 1, ...mine);
    ed.end = ed.start + mine.length - 1;
    setText(pad, all.join('\n'));
    fitHeight(ta);
  };
  ta.onblur = () => finishEditing(pad);
  ta.onkeydown = (e) => onEditorKey(pad, ed, e);
  ta.onpaste = (e) => {
    const files = [...(e.clipboardData?.items ?? [])].filter((i) => i.kind === 'file' && i.type.startsWith('image/')).map((i) => i.getAsFile()).filter(Boolean);
    if (!files.length) return;
    e.preventDefault();
    addImages(pad.id, files);
  };
}

/** Open the block holding source line `line`, or a new block there. */
function editBlockAt(pad, line, caret) {
  const b = MarginMarkdown.blocks(pad.text).find((x) => x.start <= line && line <= x.end);
  if (b) editLines(pad, b.start, b.end, caret ?? 'end');
}

/** Add an empty block after the note's last line and open it. */
function editNewBlock(pad) {
  finishEditing(pad, { repaint: false });
  const body = pad.text.replace(/\s+$/, '');
  const lines = body ? [...body.split('\n'), '', ''] : [''];
  pad.text = lines.join('\n');
  editLines(pad, lines.length - 1, lines.length - 1, 'end');
}

function onEditorKey(pad, ed, e) {
  const ta = ed.ta;
  if (e.key === 'Escape' || (e.key === 'Enter' && (e.metaKey || e.ctrlKey))) {
    e.preventDefault();
    ta.blur();
    return;
  }
  if (!ed.whole && !e.shiftKey && !e.altKey && !e.metaKey && ta.selectionStart === ta.selectionEnd) {
    const onFirstLine = !ta.value.slice(0, ta.selectionStart).includes('\n');
    const onLastLine = !ta.value.slice(ta.selectionEnd).includes('\n');
    if (e.key === 'ArrowUp' && onFirstLine) {
      const prev = MarginMarkdown.blocks(pad.text).filter((b) => b.end < ed.start).pop();
      if (prev) {
        e.preventDefault();
        editLines(pad, prev.start, prev.end, 'end');
      }
      return;
    }
    if (e.key === 'ArrowDown' && onLastLine) {
      const next = MarginMarkdown.blocks(pad.text).find((b) => b.start > ed.end);
      e.preventDefault();
      if (next) editLines(pad, next.start, next.end, 'start');
      else if (ta.value.trim()) editNewBlock(pad);
      return;
    }
    // Enter on an empty last line ends this block and starts a new one below it.
    if (e.key === 'Enter' && onLastLine && ta.value.trim() !== '' && /(^|\n)$/.test(ta.value.slice(0, ta.selectionStart)) && !/^\s*```/.test(ta.value)) {
      e.preventDefault();
      ta.value = ta.value.replace(/\n$/, '');
      ta.oninput();
      const at = ed.end + 2;
      const all = pad.text.split('\n');
      all.splice(ed.end + 1, 0, '', '');
      pad.text = all.join('\n');
      editLines(pad, at, at, 'end');
      return;
    }
  }
  // Continue a list or checklist on Enter.
  if (e.key === 'Enter' && !e.shiftKey && ta.selectionStart === ta.selectionEnd) {
    const start = ta.value.lastIndexOf('\n', ta.selectionStart - 1) + 1;
    const line = ta.value.slice(start, ta.selectionStart);
    const m = /^((?:\s*>)*\s*)([-*+] \[[ xX]\] |[-*+] |(\d+)[.)] )(.*)$/.exec(line);
    if (!m) return;
    e.preventDefault();
    if (m[4].trim() === '') {
      // An empty item ends the list.
      ta.setRangeText(m[1].replace(/\s+$/, ''), start, ta.selectionStart, 'end');
    } else {
      const marker = m[3] ? `${Number(m[3]) + 1}. ` : m[2].replace(/\[[xX]\]/, '[ ]');
      ta.setRangeText(`\n${m[1]}${marker}`, ta.selectionStart, ta.selectionStart, 'end');
    }
    ta.oninput();
  }
}

function createPad(id) {
  const el = document.createElement('section');
  el.className = 'pad';
  el.innerHTML = `
    <div class="head" role="button" tabindex="-1">
      <span class="chevron" aria-hidden="true"></span>
      <span class="swatch" aria-hidden="true"></span>
      <span class="name"></span>
      <span class="badge"></span>
      <span class="preview"></span>
      <span class="meta">
        <span class="tasks" hidden></span>
        <span class="updated"></span>
        <button class="pick" type="button" title="Select in LUNA" aria-label="Select in LUNA">◎</button>
      </span>
    </div>
    <div class="body">
      <div class="rendered"></div>
      <div class="hint"><span>Esc to finish · ↑↓ blocks</span>
        <span><button type="button" class="add-image">Image…</button> · <button type="button" class="source-toggle">Edit as Markdown</button></span></div>
    </div>`;
  const pad = {
    id,
    el,
    text: '',
    editor: null,
    head: el.querySelector('.head'),
    swatch: el.querySelector('.swatch'),
    name: el.querySelector('.name'),
    badge: el.querySelector('.badge'),
    preview: el.querySelector('.preview'),
    tasks: el.querySelector('.tasks'),
    updated: el.querySelector('.updated'),
    pick: el.querySelector('.pick'),
    rendered: el.querySelector('.rendered'),
  };

  pad.head.onclick = (e) => {
    if (e.target === pad.pick) return;
    finishEditing(pad);
    setCollapsed(id, !el.classList.contains('collapsed'));
  };
  pad.pick.onclick = () => Margin.select(session, id).catch((e) => toast(`LUNA did not select it: ${e.message ?? e}`));

  // mousedown, not click: it comes before the open textarea's blur, so the block under the
  // pointer can be found before anything is repainted.
  pad.rendered.onmousedown = (e) => {
    if (e.target.tagName === 'TEXTAREA' || e.button !== 0) return;
    const tools = e.target.closest('.table-tools');
    if (tools) {
      // Acted on at mousedown, like a checkbox: the blur that follows repaints the pad.
      e.preventDefault();
      const op = e.target.closest('button')?.dataset.op;
      const table = tools.previousElementSibling;
      if (!op || !table?.dataset.table) return;
      const top = liveLine(pad, Number(table.dataset.table));
      if (op === 'rowBelow') {
        const last = table.querySelector('tbody tr:last-child');
        editTable(pad, top, op, last ? liveLine(pad, Number(last.dataset.line)) : top);
      } else editTable(pad, top, op, Number(table.dataset.cols) - 1);
      return;
    }
    const box = e.target.closest('input[type=checkbox]');
    if (box) {
      e.preventDefault();
      finishEditing(pad);
      setText(pad, MarginMarkdown.toggleTask(pad.text, Number(box.dataset.line)));
      saveNow(id);
      paintRendered(pad);
      return;
    }
    if (e.target.classList.contains('note-img')) {
      e.preventDefault();
      $('lightbox').querySelector('img').src = e.target.src;
      $('lightbox').hidden = false;
      return;
    }
    if (e.target.closest('summary')) return; // fold or unfold a callout
    e.preventDefault();
    const blk = e.target.closest('.blk[data-start]');
    const ed = pad.editor;
    if (!blk) {
      if (ed && !ed.whole && !ed.ta.value.trim()) return ed.ta.focus(); // already in a new block
      return editNewBlock(pad);
    }
    // Lines after the block being edited move by however many lines it gained or lost.
    let start = Number(blk.dataset.start);
    const lineEl = e.target.closest('[data-line]');
    let caretLine = lineEl ? Number(lineEl.dataset.line) : null;
    if (ed && !ed.whole) {
      const shift = ed.end - ed.origEnd; // blocks on screen were drawn before this edit
      if (start > ed.start) {
        start += shift;
        if (caretLine !== null) caretLine += shift;
      }
    }
    finishEditing(pad, { repaint: false });
    editBlockAt(pad, start, caretLine ?? 'end');
  };
  pad.rendered.oncontextmenu = (e) => {
    const cell = e.target.closest('.table[data-table] th, .table[data-table] td');
    if (!cell || e.target.closest('textarea')) return; // anything else keeps the usual menu
    e.preventDefault();
    showTableMenu(pad, cell, e.clientX, e.clientY);
  };

  el.querySelector('.add-image').onmousedown = (e) => e.preventDefault(); // keep the textarea focused
  el.querySelector('.add-image').onclick = () => {
    const input = $('file');
    input.value = '';
    input.onchange = () => addImages(id, [...input.files]);
    input.click();
  };
  const toggle = el.querySelector('.source-toggle');
  toggle.onmousedown = (e) => e.preventDefault();
  toggle.onclick = () => {
    const whole = pad.editor?.whole;
    finishEditing(pad);
    if (!whole) {
      const n = pad.text.split('\n').length;
      editLines(pad, 0, n - 1, 'end', { whole: true });
    }
  };

  // HTML drops (LUNA's own path drops are not readable by the page).
  el.addEventListener('dragover', (e) => {
    if (![...(e.dataTransfer?.items ?? [])].some((i) => i.kind === 'file')) return;
    e.preventDefault();
    el.classList.add('drop');
  });
  el.addEventListener('dragleave', (e) => {
    if (!el.contains(e.relatedTarget)) el.classList.remove('drop');
  });
  el.addEventListener('drop', (e) => {
    el.classList.remove('drop');
    const files = [...(e.dataTransfer?.files ?? [])].filter((f) => f.type.startsWith('image/'));
    if (!files.length) return;
    e.preventDefault();
    if (el.classList.contains('collapsed')) setCollapsed(id, false);
    addImages(id, files);
  });
  return pad;
}

/** Bring a pad up to date with a row, without disturbing a note being typed. */
function paintPad(pad, row) {
  const keep = ['editing', 'source', 'drop'].filter((c) => pad.el.classList.contains(c));
  pad.el.className = ['pad', `kind-${row.kind}`, ...(row.kind === 'mix' ? ['mix'] : []), ...keep].join(' ');
  pad.name.textContent = row.name;
  pad.badge.textContent = BADGE[row.kind] ?? '';
  pad.badge.hidden = !BADGE[row.kind];
  pad.swatch.style.background = row.color || '';
  pad.head.style.paddingLeft = `calc(8px + ${Math.min(row.depth, 4) * 10} * var(--u))`;
  pad.pick.hidden = row.kind === 'mix';
  pad.updated.textContent = ago(row.updated);
  pad.updated.title = row.updated ? `Edited ${new Date(row.updated).toLocaleString()}` : '';
  pad.el.classList.toggle('focused', row.focused);
  const collapsed = folding.get(row.id) ?? (row.kind === 'mix' ? !view.mixOpen : row.collapsed);
  pad.el.classList.toggle('collapsed', collapsed);
  const busy = pad.editor || pending.has(row.id);
  if (!busy && pad.text !== row.text) pad.text = row.text;
  if (!pad.editor) paintRendered(pad);
}

function padFor(id) {
  let pad = pads.get(id);
  if (!pad) {
    pad = createPad(id);
    pads.set(id, pad);
  }
  return pad;
}

function render() {
  try {
    renderNow();
  } catch (e) {
    reportError('render', e);
  }
}

function renderNow() {
  const root = $('tracks');
  const query = $('search').value;
  const rows = session ? Margin.rows(session, { mode: view.mode, query }) : [];
  const ids = new Set(rows.map((r) => r.id));
  if (session) ids.add(Margin.MIX_ID);
  for (const [id, pad] of pads) {
    if (!ids.has(id)) {
      saveNow(id); // deselected while typing: the note is saved before its pad goes
      pad.el.remove();
      pads.delete(id);
    }
  }
  if (session) {
    const mix = padFor(Margin.MIX_ID);
    if (mix.el.parentNode !== $('mix-slot')) $('mix-slot').appendChild(mix.el);
    paintPad(mix, Margin.mixRow(session));
  }
  rows.forEach((row, index) => {
    const pad = padFor(row.id);
    // Only move a pad that is out of place: moving the one being typed in would drop its focus.
    if (root.children[index] !== pad.el) root.insertBefore(pad.el, root.children[index] ?? null);
    paintPad(pad, row);
  });
  for (const b of document.querySelectorAll('.modes button')) b.setAttribute('aria-pressed', String(b.dataset.mode === view.mode && !query.trim()));
  const empty = $('empty');
  empty.hidden = !session || rows.length > 0;
  if (!session) empty.textContent = '';
  else if (query.trim()) empty.textContent = 'No track or bus matches that search.';
  else if (view.mode === 'selected') empty.innerHTML = 'Select a <b>track</b> or <b>bus</b> in LUNA to see its note.';
  else if (view.mode === 'noted') empty.textContent = 'No track or bus has a note yet.';
  else empty.textContent = 'This session has no tracks or buses.';
  if (diagOpen) renderDiag();
}

// ---- diagnostics ------------------------------------------------------------------------

let probeResults = null;
function renderDiag() {
  const el = $('diag');
  if (!session) {
    el.textContent = 'No session.';
    return;
  }
  const r = Margin.selectionReport(session);
  const fmt = (c) => `${MarginMarkdown.escape(c.name ?? '?')} <span>(${c.kind}, ${MarginMarkdown.escape(c.id)})</span>`;
  const images = Margin.images(session);
  const imageIds = images.records.value ?? [];
  const bytes = imageIds.reduce((n, id) => n + (Number(images.value(id, 'bytes').value) || 0), 0);
  el.innerHTML = `
    <div><b>selectionTracks</b>: ${r.selectionTracks.length ? r.selectionTracks.map(fmt).join(', ') : 'none'}</div>
    <div><b>lastSelectedTrack</b>: ${r.lastSelectedTrack ? fmt(r.lastSelectedTrack) : 'none'}</div>
    <div><b>images</b>: ${imageIds.length}, ${Math.round(bytes / 1024)} KB</div>
    <div id="probe">${
      probeResults === 'running'
        ? 'Testing storage…'
        : probeResults
          ? probeResults.map((p) => `<span class="${p.ok ? 'ok' : 'bad'}">${Math.round(p.size / 1000)} KB ${p.ok ? '✓' : '✗'} ${p.ms} ms${p.error ? ` ${MarginMarkdown.escape(String(p.error))}` : ''}</span>`).join('<br>')
          : ''
    }</div>
    <button id="probe-run">Test storage sizes</button>`;
  $('probe-run').onclick = async () => {
    probeResults = 'running';
    renderDiag();
    try {
      probeResults = await Margin.storageProbe(session);
    } catch (e) {
      probeResults = [{ size: 0, ok: false, ms: 0, error: e.message ?? e }];
    }
    renderDiag();
  };
}

// ---- session ----------------------------------------------------------------------------

/** Follow each channel's name, colour, folder and stored note. Called when the lists change. */
function watchChannels() {
  releaseAll(channelReleases);
  const store = Margin.notes(session);
  const channels = Margin.channels(session, { includeHidden: true });
  // Subscribe to each channel node on its own, never recursively: below a channel sit its
  // meters, which push ~30 times a second whenever a plugin outputs even a noise floor.
  const live = new Set(channels.map((ch) => ch.id));
  for (const [id, release] of channelWatches) {
    if (!live.has(id)) {
      release();
      channelWatches.delete(id);
    }
  }
  for (const ch of channels) {
    if (!channelWatches.has(ch.id)) channelWatches.set(ch.id, ch.watch().release);
  }
  for (const ch of channels) {
    channelReleases.push(ch.name.onChange(render));
    channelReleases.push(ch.color.onChange(render));
    channelReleases.push(ch.folderUid.onChange(render));
    // Changes made by another open copy of Margin.
    channelReleases.push(store.value(ch.id, 'text').onChange(render));
    channelReleases.push(store.value(ch.id, 'collapsed').onChange(render));
  }
  channelReleases.push(store.value(Margin.MIX_ID, 'text').onChange(render));
  render();
}

async function offerImport(bound) {
  let found = [];
  try {
    found = await Margin.trackNotesToImport(bound);
  } catch {
    return;
  }
  if (session !== bound) return;
  const menuItem = document.querySelector('#menu [data-act=import]');
  menuItem.hidden = found.length === 0;
  if (!found.length) {
    $('banner').hidden = true;
    return;
  }
  $('banner-text').textContent = `This session has ${found.length} note${found.length === 1 ? '' : 's'} from Track Notes.`;
  $('banner').hidden = false;
}

async function runImport() {
  $('banner').hidden = true;
  const bound = session;
  try {
    const n = await Margin.importTrackNotes(bound);
    toast(`Imported ${n} note${n === 1 ? '' : 's'} from Track Notes`, 'info');
  } catch (e) {
    toast(`Import failed: ${e.message ?? e}`);
  }
  document.querySelector('#menu [data-act=import]').hidden = true;
  render();
}

// LUNA reports a session change through both sessions.focused and sessions.items, and a
// session opened from a template may not answer watches until it has finished loading. So
// rebinds run one at a time, and a failed one is retried while a session is open, instead of
// leaving the panel on "No session open".
let binding = Promise.resolve();
let bindFailures = 0;
const BIND_RETRIES = 6;
function rebind() {
  binding = binding.then(bindSession).then(
    () => {
      bindFailures = 0;
    },
    (e) => {
      if (luna.sessions.current() && bindFailures < BIND_RETRIES) {
        bindFailures += 1;
        $('status').textContent = 'Opening session…';
        console.warn('rebind failed, retrying', e);
        setTimeout(rebind, 500 * bindFailures);
      } else {
        bindFailures = 0;
        reportError('session', e);
      }
    },
  );
  return binding;
}

async function bindSession() {
  await saveAllNow();
  releaseAll(releases);
  releaseAll(channelReleases);
  for (const release of channelWatches.values()) release();
  channelWatches.clear();
  folding.clear();
  for (const pad of pads.values()) pad.el.remove();
  pads.clear();
  $('banner').hidden = true;
  session = luna.sessions.current();
  if (!session) {
    $('status').textContent = 'No session open';
    render();
    return;
  }
  const bound = session;
  // Watch only what Margin reads. session.ready() subscribes to the whole session tree,
  // meters included: on a 225-channel template it froze the page for ~10 s while loading and
  // then sent ~600 KB/s of meter levels, so replies queued past the SDK's 10 s timeout and
  // the page reconnected forever. These watches load in well under a second and push
  // ~6 KB/s, mostly the session's own transport position.
  const watches = [
    session.watch(),
    session.tracks.watch(),
    session.buses.watch(),
    session.context.watch(),
    session.storage.watch({ recursive: true }), // other Margin copies' edits; no meters here
  ];
  releases.push(...watches.map((w) => w.release));
  await Promise.all(watches.map((w) => w.ready));
  if (session !== bound) return; // the user switched sessions while this one was loading
  try {
    await Margin.load(session);
  } catch (e) {
    $('status').textContent = `This LUNA cannot store notes in the session (${e.code ?? e.message})`;
    session = null;
    render();
    return;
  }
  if (session !== bound) return; // the user switched sessions while this one was loading
  const paintStatus = () => ($('status').textContent = session.name.value ?? session.uid);
  paintStatus();
  releases.push(session.name.onChange(paintStatus));
  releases.push(session.tracks.onChange(watchChannels));
  releases.push(session.buses.onChange(watchChannels));
  releases.push(session.context.selectionTracks.onChange(render));
  releases.push(session.context.lastSelectedTrack.onChange(render));
  releases.push(session.context.hiddenTracks.onChange(render));
  releases.push(Margin.images(session).records.onChange(render));
  watchChannels();
  Margin.removeUnusedImages(session).catch(() => {});
  offerImport(bound);
}

// ---- markdown import --------------------------------------------------------------------

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

/** The plan for what is in the import box now, or null with nothing to read. */
function importPlanNow() {
  const text = $('import-text').value;
  if (!session || !text.trim()) return null;
  return Margin.importPlan(session, text);
}

function paintImportSummary() {
  const plan = importPlanNow();
  const out = $('import-summary');
  const go = $('import-go');
  if (!plan) {
    out.innerHTML = session ? '' : 'No session open.';
    go.disabled = true;
    go.textContent = 'Import';
    return;
  }
  const count = (c) => plan.items.filter((i) => i.change === c).length;
  const changing = plan.items.filter((i) => i.change !== 'same');
  const parts = [];
  if (!plan.items.length) parts.push('No section names a channel in this session.');
  else parts.push(`${count('replace')} to replace, ${count('new')} new, ${count('same')} already the same.`);
  if (changing.length) parts.push(`<ul>${changing.map((i) => `<li>${esc(i.name)}${i.change === 'new' ? ' (new)' : ''}</li>`).join('')}</ul>`);
  const pics = changing.filter((i) => i.dropsImages);
  if (pics.length) {
    parts.push(`<div class="warn">Pictures in ${pics.map((i) => esc(i.name)).join(', ')} will no longer be shown; “Remove unused images” deletes them.</div>`);
  }
  if (plan.unmatched.length) parts.push(`<div class="warn">No channel left for: ${plan.unmatched.map(esc).join(', ')}</div>`);
  if (plan.keptHeadings.length) {
    parts.push(`<div>Kept as note text (no channel has the name): ${plan.keptHeadings.map((h) => esc(h.count > 1 ? `${h.name} ×${h.count}` : h.name)).join(', ')}</div>`);
  }
  out.innerHTML = parts.join('');
  go.disabled = changing.length === 0;
  go.textContent = changing.length ? `Import ${changing.length} note${changing.length === 1 ? '' : 's'}` : 'Import';
}

function showImporter(open) {
  $('importer').hidden = !open;
  if (open) {
    $('import-text').value = '';
    paintImportSummary();
    $('import-text').focus();
  } else {
    $('menu-button').focus();
  }
}

async function runMarkdownImport() {
  const bound = session;
  const plan = importPlanNow();
  if (!bound || !plan) return;
  $('import-go').disabled = true;
  try {
    for (const pad of pads.values()) finishEditing(pad);
    await saveAllNow();
    const n = await Margin.applyImport(bound, Margin.importPlan(bound, $('import-text').value));
    showImporter(false);
    toast(`Imported ${n} note${n === 1 ? '' : 's'}`, 'info');
  } catch (e) {
    toast(`Import failed: ${e.message ?? e}`);
    $('import-go').disabled = false;
  }
  render();
}

function wireImporter() {
  const sheet = $('importer');
  $('import-text').oninput = paintImportSummary;
  $('import-cancel').onclick = () => showImporter(false);
  $('import-go').onclick = runMarkdownImport;
  // Escape is LUNA's key: claim it only while the sheet is open, and only inside it.
  sheet.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.isComposing) return;
    e.preventDefault();
    e.stopPropagation();
    showImporter(false);
  });
  const isFile = (e) => [...(e.dataTransfer?.items ?? [])].some((i) => i.kind === 'file');
  sheet.addEventListener('dragover', (e) => {
    if (!isFile(e)) return;
    e.preventDefault();
    sheet.classList.add('drop');
  });
  sheet.addEventListener('dragleave', (e) => {
    if (!sheet.contains(e.relatedTarget)) sheet.classList.remove('drop');
  });
  sheet.addEventListener('drop', async (e) => {
    sheet.classList.remove('drop');
    const file = [...(e.dataTransfer?.files ?? [])][0];
    if (!file) return;
    e.preventDefault();
    e.stopPropagation();
    try {
      $('import-text').value = await file.text();
    } catch (err) {
      toast(`Could not read ${file.name}: ${err.message ?? err}`);
    }
    paintImportSummary();
  });
}

// ---- toolbar ----------------------------------------------------------------------------

function copyText(text) {
  const done = () => toast('Copied all notes', 'info');
  const fallback = () => {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    ok ? done() : toast('Could not copy to the clipboard');
  };
  if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(done, fallback);
  else fallback();
}

function wireToolbar() {
  for (const b of document.querySelectorAll('.modes button')) {
    b.onclick = () => {
      view.mode = b.dataset.mode;
      saveView();
      $('search').value = '';
      render();
    };
  }
  $('search').oninput = render;
  $('search').onkeydown = (e) => {
    if (e.key === 'Escape') {
      $('search').value = '';
      render();
      $('search').blur();
    }
  };
  const menu = $('menu');
  const menuButton = $('menu-button');
  const showMenu = (open) => {
    menu.hidden = !open;
    menuButton.setAttribute('aria-expanded', String(open));
  };
  menuButton.onclick = (e) => {
    e.stopPropagation();
    showMenu(menu.hidden);
  };
  document.addEventListener('click', (e) => {
    if (!menu.hidden && !menu.contains(e.target)) showMenu(false);
  });
  // Escape is LUNA's key: claim it only while the menu is open, and only inside it.
  menu.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.isComposing) return;
    e.preventDefault();
    e.stopPropagation();
    showMenu(false);
    menuButton.focus();
  });
  menu.onclick = async (e) => {
    // Text size stays open so it can be stepped more than once.
    const size = e.target.closest('[data-size]');
    if (size) {
      stepTextSize(Number(size.dataset.size));
      return;
    }
    const act = e.target.dataset.act;
    if (!act) return;
    showMenu(false);
    if (act === 'reload') {
      // LUNA keeps a closed panel's page running; this loads Margin's files afresh.
      for (const pad of pads.values()) finishEditing(pad);
      await saveAllNow();
      location.reload();
      return;
    }
    if (!session && act !== 'diag') return;
    if (act === 'collapse' || act === 'expand') {
      for (const id of pads.keys()) setCollapsed(id, act === 'collapse');
    } else if (act === 'copy') {
      await saveAllNow();
      copyText(Margin.exportMarkdown(session));
    } else if (act === 'import') {
      runImport();
    } else if (act === 'import-md') {
      showImporter(true);
    } else if (act === 'cleanup') {
      await saveAllNow();
      const n = await Margin.removeUnusedImages(session);
      toast(n ? `Removed ${n} unused image${n === 1 ? '' : 's'}` : 'No unused images', 'info');
    } else if (act === 'diag') {
      diagOpen = !diagOpen;
      $('diag').hidden = !diagOpen;
      if (diagOpen) renderDiag();
    }
  };
  $('banner-yes').onclick = runImport;
  $('banner-no').onclick = () => ($('banner').hidden = true);
  $('lightbox').onclick = () => ($('lightbox').hidden = true);
  // Dropping an image anywhere but a pad must not navigate the page away.
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());
  // Keep "edited 3m" labels current.
  setInterval(() => {
    for (const pad of pads.values()) {
      const updated = pad.id && session ? Margin.note(session, pad.id).updated : null;
      pad.updated.textContent = ago(updated);
    }
  }, 60_000);
}

async function connect() {
  applyTextSize();
  wireToolbar();
  wireTableMenu();
  wireImporter();
  for (;;) {
    try {
      // Inside LUNA the page URL carries ?port=; in a browser this falls back to LUNA on localhost.
      luna = await Luna.connect();
      break;
    } catch (e) {
      $('status').textContent = e instanceof Luna.NotRunning ? 'Waiting for LUNA…' : e.message;
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  // LUNA's standard undo, redo, play and record keys for keys this page does not handle.
  // Keys typed into a note or the search field are left to them.
  Luna.bindShortcuts(luna);
  await luna.sessions.ready();
  luna.sessions.focused.onChange(rebind);
  luna.sessions.items.onChange(rebind);
  // The status line must follow the connection both ways: after a drop the SDK reconnects,
  // re-subscribes and reloads by itself, and the page re-binds so nothing is left stale.
  let dropped = false;
  luna.status.onChange(() => {
    const state = luna.status.value;
    if (state === 'disconnected' || state === 'connecting') {
      dropped = true;
      $('status').textContent = 'Reconnecting to LUNA…';
    } else if (state === 'closed') {
      $('status').textContent = 'Disconnected from LUNA. Use ⋯ › Reload Margin';
    } else if (state === 'connected' && dropped) {
      dropped = false;
      rebind();
    }
  });
  // LUNA removes the page when the session closes: save whatever is still being typed.
  window.addEventListener('pagehide', saveAllNow);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') saveAllNow();
  });
  window.addEventListener('resize', () => {
    for (const pad of pads.values()) if (pad.editor) fitHeight(pad.editor.ta);
  });
  await rebind();
}

connect();
