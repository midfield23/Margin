// Margin: DOM wiring. Connects to LUNA, follows the focused session, and renders the pads
// logic.js computes. Every listener returned by onChange is kept so it can be released when
// the session changes.

const $ = (id) => document.getElementById(id);
const SAVE_DELAY_MS = 400;
const PREFS_KEY = `${Margin.ID}.view`;

let luna;
let session;
let releases = [];
let channelReleases = [];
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
    return { mode: ['selected', 'noted', 'all'].includes(v.mode) ? v.mode : 'selected', mixOpen: v.mixOpen !== false };
  } catch {
    return { mode: 'selected', mixOpen: true };
  }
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
  if (message) toastTimer = setTimeout(() => (el.hidden = true), kind === 'info' ? 2500 : 6000);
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
  return enqueue(() => Margin.setText(entry.session, id, entry.text));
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

/** Store image files and put their markdown into a pad's note at the cursor. */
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
  const ta = pad.textarea;
  const text = ta.value;
  const at = pad.editing ? ta.selectionStart : text.length;
  const before = text.slice(0, at);
  const insert = `${before && !before.endsWith('\n') ? '\n' : ''}${snippets.join('\n')}\n`;
  ta.value = before + insert + text.slice(at);
  saveSoon(id, ta.value);
  if (pad.editing) {
    ta.selectionStart = ta.selectionEnd = at + insert.length;
    fitHeight(ta);
  } else {
    saveNow(id);
    paintRendered(pad);
  }
}

// ---- pads -------------------------------------------------------------------------------

function fitHeight(textarea) {
  textarea.style.height = 'auto';
  textarea.style.height = `${textarea.scrollHeight + 2}px`;
}

function paintRendered(pad) {
  const text = pad.textarea.value;
  const empty = text.trim() === '';
  pad.rendered.classList.toggle('empty', empty);
  pad.rendered.innerHTML = empty
    ? MarginMarkdown.escape(pad.id === Margin.MIX_ID ? 'Notes for the whole mix…' : 'Add a note…')
    : MarginMarkdown.render(text, { imageUrl: (imageId) => Margin.imageUrl(session, imageId) });
  pad.preview.textContent = Margin.preview(text);
  const { open, done } = MarginMarkdown.taskCounts(text);
  pad.tasks.hidden = open + done === 0;
  pad.tasks.textContent = `☐ ${done}/${open + done}`;
  pad.tasks.className = `tasks ${open ? 'open' : 'done'}`;
}

function startEditing(pad) {
  if (pad.editing) return;
  pad.editing = true;
  pad.el.classList.add('editing');
  pad.rendered.hidden = true;
  pad.textarea.hidden = false;
  fitHeight(pad.textarea);
  pad.textarea.focus();
}

function stopEditing(pad) {
  if (!pad.editing) return;
  pad.editing = false;
  pad.el.classList.remove('editing');
  pad.textarea.hidden = true;
  pad.rendered.hidden = false;
  saveNow(pad.id);
  paintRendered(pad);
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
        <button class="icon pick" type="button" title="Select in LUNA">◎</button>
      </span>
    </div>
    <div class="body">
      <div class="rendered"></div>
      <textarea hidden spellcheck="true" placeholder="Markdown: **bold**, - [ ] to-do, # heading. Paste or drop images."></textarea>
      <div class="hint"><span>Markdown · paste or drop images · Esc to finish</span><button type="button" class="add-image">Add image…</button></div>
    </div>`;
  const pad = {
    id,
    el,
    editing: false,
    head: el.querySelector('.head'),
    swatch: el.querySelector('.swatch'),
    name: el.querySelector('.name'),
    badge: el.querySelector('.badge'),
    preview: el.querySelector('.preview'),
    tasks: el.querySelector('.tasks'),
    updated: el.querySelector('.updated'),
    pick: el.querySelector('.pick'),
    rendered: el.querySelector('.rendered'),
    textarea: el.querySelector('textarea'),
  };

  pad.head.onclick = (e) => {
    if (e.target === pad.pick) return;
    setCollapsed(id, !el.classList.contains('collapsed'));
  };
  pad.pick.onclick = () => Margin.select(session, id).catch((e) => toast(`LUNA did not select it: ${e.message ?? e}`));

  pad.rendered.onclick = (e) => {
    const box = e.target.closest('input[type=checkbox]');
    if (box) {
      const next = MarginMarkdown.toggleTask(pad.textarea.value, Number(box.dataset.line));
      pad.textarea.value = next;
      saveSoon(id, next);
      saveNow(id);
      paintRendered(pad);
      return;
    }
    if (e.target.classList.contains('note-img')) {
      $('lightbox').querySelector('img').src = e.target.src;
      $('lightbox').hidden = false;
      return;
    }
    startEditing(pad);
  };

  const ta = pad.textarea;
  ta.oninput = () => {
    fitHeight(ta);
    saveSoon(id, ta.value);
  };
  ta.onblur = () => stopEditing(pad);
  ta.onkeydown = (e) => {
    if (e.key === 'Escape' || (e.key === 'Enter' && (e.metaKey || e.ctrlKey))) {
      e.preventDefault();
      ta.blur();
      return;
    }
    // Continue a list or checklist on Enter.
    if (e.key === 'Enter' && !e.shiftKey && ta.selectionStart === ta.selectionEnd) {
      const start = ta.value.lastIndexOf('\n', ta.selectionStart - 1) + 1;
      const line = ta.value.slice(start, ta.selectionStart);
      const m = /^(\s*)([-*+] \[[ xX]\] |[-*+] |(\d+)[.)] )(.*)$/.exec(line);
      if (!m) return;
      e.preventDefault();
      if (m[4].trim() === '') {
        // An empty item ends the list.
        ta.setRangeText('', start, ta.selectionStart, 'end');
      } else {
        const marker = m[3] ? `${Number(m[3]) + 1}. ` : m[2].replace(/\[[xX]\]/, '[ ]');
        ta.setRangeText(`\n${m[1]}${marker}`, ta.selectionStart, ta.selectionStart, 'end');
      }
      ta.oninput();
    }
  };
  ta.onpaste = (e) => {
    const files = [...(e.clipboardData?.items ?? [])].filter((i) => i.kind === 'file' && i.type.startsWith('image/')).map((i) => i.getAsFile()).filter(Boolean);
    if (!files.length) return;
    e.preventDefault();
    addImages(id, files);
  };
  el.querySelector('.add-image').onmousedown = (e) => e.preventDefault(); // keep the textarea focused
  el.querySelector('.add-image').onclick = () => {
    const input = $('file');
    input.value = '';
    input.onchange = () => addImages(id, [...input.files]);
    input.click();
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
  pad.el.className = `pad kind-${row.kind}${row.kind === 'mix' ? ' mix' : ''}${pad.editing ? ' editing' : ''}`;
  pad.name.textContent = row.name;
  pad.badge.textContent = BADGE[row.kind] ?? '';
  pad.badge.hidden = !BADGE[row.kind];
  pad.swatch.style.background = row.color || '';
  pad.head.style.paddingLeft = `${8 + Math.min(row.depth, 4) * 10}px`;
  pad.pick.hidden = row.kind === 'mix';
  pad.updated.textContent = ago(row.updated);
  pad.updated.title = row.updated ? `Edited ${new Date(row.updated).toLocaleString()}` : '';
  pad.el.classList.toggle('focused', row.focused);
  const collapsed = folding.get(row.id) ?? (row.kind === 'mix' ? !view.mixOpen : row.collapsed);
  pad.el.classList.toggle('collapsed', collapsed);
  const busy = pad.editing || pending.has(row.id);
  if (!busy && pad.textarea.value !== row.text) pad.textarea.value = row.text;
  if (!pad.editing) paintRendered(pad);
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
  for (const b of document.querySelectorAll('.modes button')) b.classList.toggle('on', b.dataset.mode === view.mode && !query.trim());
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
  for (const ch of Margin.channels(session, { includeHidden: true })) {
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

async function bindSession() {
  await saveAllNow();
  releaseAll(releases);
  releaseAll(channelReleases);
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
  await session.ready();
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
  $('menu-button').onclick = (e) => {
    e.stopPropagation();
    menu.hidden = !menu.hidden;
  };
  document.addEventListener('click', (e) => {
    if (!menu.hidden && !menu.contains(e.target)) menu.hidden = true;
  });
  menu.onclick = async (e) => {
    const act = e.target.dataset.act;
    if (!act) return;
    menu.hidden = true;
    if (!session && act !== 'diag') return;
    if (act === 'collapse' || act === 'expand') {
      for (const id of pads.keys()) setCollapsed(id, act === 'collapse');
    } else if (act === 'copy') {
      await saveAllNow();
      copyText(Margin.exportMarkdown(session));
    } else if (act === 'import') {
      runImport();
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
  wireToolbar();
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
  luna.sessions.focused.onChange(bindSession);
  luna.sessions.items.onChange(bindSession);
  luna.status.onChange(() => {
    if (luna.status.value === 'disconnected') $('status').textContent = 'Reconnecting…';
  });
  // LUNA removes the page when the session closes: save whatever is still being typed.
  window.addEventListener('pagehide', saveAllNow);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') saveAllNow();
  });
  window.addEventListener('resize', () => {
    for (const pad of pads.values()) if (pad.editing) fitHeight(pad.textarea);
  });
  await bindSession();
}

connect();
