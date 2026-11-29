// Margin: logic that does not touch the DOM, so tests can exercise it against Luna.MockEngine.
//
// Every user-facing channel can have a note: audio, instrument and other tracks, aux buses,
// folders and the master bus. There is also one note for the whole mix.
//
// Storage (session storage, saved with the session, never in LUNA's undo history):
//   <id>.notes   record = channel id, or MIX_ID for the mix pad
//                fields: text (markdown), collapsed (bool), updated (ms since epoch)
//   <id>.images  record = image id; fields: data (a data: URL), owner (channel id),
//                bytes, added. A note shows one with ![alt](margin:<image id>).
//   <id>.meta    record 'import', field 'trackNotes': true once Track Notes was imported.

const ID = 'com.tobaccoroadstudios.margin';

const Margin = {
  ID,
  NOTES: `${ID}.notes`,
  IMAGES: `${ID}.images`,
  META: `${ID}.meta`,
  PROBE: `${ID}.probe`,
  MIX_ID: 'mix',
  /** elderberry's Track Notes 0.1.0 storage context, for the one-time import. */
  TRACK_NOTES: 'se.strawberryhill.track-notes.tracks',
  /** Pasted images are scaled to fit this many pixels on their long edge. */
  IMAGE_MAX_EDGE: 1600,
  /** And re-encoded until their data URL is at most this long. */
  IMAGE_MAX_BYTES: 600_000,

  notes(session) {
    return session.storage.context(Margin.NOTES);
  },
  images(session) {
    return session.storage.context(Margin.IMAGES);
  },
  meta(session) {
    return session.storage.context(Margin.META);
  },

  /** Fetch Margin's stored data. Call once per session before reading any. */
  async load(session) {
    await Promise.all([Margin.notes(session).load(), Margin.images(session).load(), Margin.meta(session).load()]);
  },

  // ---- channels -------------------------------------------------------------------------

  /** What a channel is, for its badge: track, bus, folder or master. */
  kind(ch) {
    if (ch instanceof Luna.Bus) return ch.isMaster ? 'master' : ch.isFolder ? 'folder' : 'bus';
    return 'track';
  },

  /** A channel the user works with: no click, count-in, cue, input or monitor channels. */
  isUserChannel(ch) {
    if (ch instanceof Luna.Bus) {
      const t = ch.busType.value;
      return t === 'aux' || t === 'master';
    }
    const t = ch.trackType.value;
    return t !== 'click' && t !== 'count_in';
  },

  /** A track colour (packed ARGB integer) as CSS, or '' when the channel has none. */
  colorCss(argb) {
    if (typeof argb !== 'number' || argb >>> 24 === 0) return '';
    return `rgb(${(argb >>> 16) & 255}, ${(argb >>> 8) & 255}, ${argb & 255})`;
  },

  /** How many folders a channel sits inside. */
  depth(session, ch) {
    let d = 0;
    let uid = ch.folderUid.value;
    const seen = new Set();
    while (uid && !seen.has(uid) && d < 16) {
      seen.add(uid);
      d++;
      uid = session.buses.byId(uid)?.folderUid.value ?? null;
    }
    return d;
  },

  /**
   * Every user channel in LUNA's order, the master bus last. Channels hidden in LUNA are
   * left out unless `includeHidden`.
   */
  channels(session, { includeHidden = false } = {}) {
    const hidden = new Set(includeHidden ? [] : session.context.hiddenTracks.value ?? []);
    const list = session.channelsInOrder.filter((ch) => Margin.isUserChannel(ch) && !hidden.has(ch.id));
    const master = list.filter((ch) => Margin.kind(ch) === 'master');
    return [...list.filter((ch) => Margin.kind(ch) !== 'master'), ...master];
  },

  /** Find a track or bus by id. */
  channel(session, id) {
    return session.tracks.byId(id) ?? session.buses.byId(id);
  },

  /**
   * Ids of the selected channels. When the selection holds none, the channel the user last
   * clicked counts as selected.
   */
  selectedIds(session) {
    const known = new Set(Margin.channels(session, { includeHidden: true }).map((c) => c.id));
    const selected = (session.context.selectionTracks.value ?? []).filter((id) => known.has(id));
    if (selected.length > 0) return selected;
    const last = session.context.lastSelectedTrack.value;
    return last && known.has(last) ? [last] : [];
  },

  /** Select one channel in LUNA, as a click on it would. */
  async select(session, id) {
    await session.context.selectionTracks.set([id]);
    await session.context.lastSelectedTrack.set(id);
  },

  // ---- notes ----------------------------------------------------------------------------

  /** One note. A channel without one has empty text and an expanded pad. */
  note(session, id) {
    const store = Margin.notes(session);
    const text = store.value(id, 'text').value;
    const collapsed = store.value(id, 'collapsed').value;
    const updated = store.value(id, 'updated').value;
    return {
      text: typeof text === 'string' ? text : '',
      collapsed: collapsed === true,
      updated: typeof updated === 'number' ? updated : null,
    };
  },

  /** The first non-empty line of a note, without its markdown, for a folded pad. */
  preview(text) {
    const line = String(text ?? '').split('\n').find((l) => l.trim() !== '' && !/^\s*```/.test(l));
    if (!line) return '';
    return line
      .replace(/^(?:\s*>)+\s*/, '')
      .replace(/^\[![^\]]+\][+-]?\s*/, '')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '🖼')
      .replace(/^\s*(#{1,6}|>|[-*+](?: \[[ xX]\])?|\d+[.)])\s+/, '')
      .replace(/(\*\*|__|~~|`)/g, '')
      .trim();
  },

  /** One row per channel the panel shows. */
  row(session, ch, selected, focusedId) {
    const note = Margin.note(session, ch.id);
    return {
      id: ch.id,
      name: ch.name.value ?? ch.id,
      kind: Margin.kind(ch),
      color: Margin.colorCss(ch.color.value),
      depth: Margin.depth(session, ch),
      text: note.text,
      collapsed: note.collapsed,
      updated: note.updated,
      hasNote: note.text.trim() !== '',
      preview: Margin.preview(note.text),
      tasks: MarginMarkdown.taskCounts(note.text),
      selected,
      focused: ch.id === focusedId,
    };
  },

  /** Whether a row matches a search: every word in its name or note, case ignored. */
  matches(row, query) {
    const words = String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    const hay = `${row.name}\n${row.text}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  },

  /**
   * The pads to show. `mode` is 'selected' (what is selected in LUNA), 'noted' (every
   * channel with a note) or 'all'. A search looks through every channel, whatever the mode.
   */
  rows(session, { mode = 'selected', query = '' } = {}) {
    const selected = new Set(Margin.selectedIds(session));
    const focusedId = session.context.lastSelectedTrack.value;
    const searching = query.trim() !== '';
    const list = Margin.channels(session, { includeHidden: mode === 'selected' && !searching });
    return list
      .map((ch) => Margin.row(session, ch, selected.has(ch.id), focusedId))
      .filter((r) => {
        if (searching) return Margin.matches(r, query);
        if (mode === 'all') return true;
        if (mode === 'noted') return r.hasNote;
        return r.selected;
      });
  },

  /** The mix pad. */
  mixRow(session) {
    const note = Margin.note(session, Margin.MIX_ID);
    return {
      id: Margin.MIX_ID,
      name: 'Mix notes',
      kind: 'mix',
      color: '',
      depth: 0,
      ...note,
      hasNote: note.text.trim() !== '',
      preview: Margin.preview(note.text),
      tasks: MarginMarkdown.taskCounts(note.text),
      selected: false,
      focused: false,
    };
  },

  /** Write one storage field, creating it the first time. Never undoable. */
  async write(store, record, field, value) {
    const prop = store.value(record, field);
    if (prop.value === value) return;
    if (prop.value === undefined) {
      // `add` keeps the value of a field that already exists, so check before leaving.
      await store.add(record, field, value);
      if (prop.value === value) return;
    }
    await store.set(record, field, value);
  },

  /** Save a note's text and when it changed. */
  async setText(session, id, text, now = Date.now()) {
    const store = Margin.notes(session);
    if (store.value(id, 'text').value === text) return;
    await Margin.write(store, id, 'text', text);
    await Margin.write(store, id, 'updated', now);
  },

  /** Fold or unfold a pad. */
  async setCollapsed(session, id, collapsed) {
    await Margin.write(Margin.notes(session), id, 'collapsed', collapsed);
  },

  // ---- images ---------------------------------------------------------------------------

  newImageId(now = Date.now()) {
    return `img${now.toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  },

  /** A stored image's data URL, or null. */
  imageUrl(session, imageId) {
    const data = Margin.images(session).value(imageId, 'data').value;
    return typeof data === 'string' && data.startsWith('data:image/') ? data : null;
  },

  /** Store an image (a data: URL) for a note; resolves to its id. */
  async addImage(session, ownerId, dataUrl, now = Date.now()) {
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) throw new Error('Not an image');
    if (dataUrl.length > Margin.IMAGE_MAX_BYTES) throw new Error(`Image is too large (${Math.round(dataUrl.length / 1024)} KB)`);
    const id = Margin.newImageId(now);
    const store = Margin.images(session);
    await store.add(id, 'data', dataUrl);
    await store.add(id, 'owner', ownerId);
    await store.add(id, 'bytes', dataUrl.length);
    await store.add(id, 'added', now);
    return id;
  },

  /** The markdown that shows an image. */
  imageMarkdown(imageId, alt = 'image') {
    return `![${alt}](margin:${imageId})`;
  },

  /** Remove stored images no note refers to any more; resolves to how many went. */
  async removeUnusedImages(session) {
    const notes = Margin.notes(session);
    const used = new Set();
    for (const record of notes.records.value ?? []) {
      for (const id of MarginMarkdown.imageIds(notes.value(record, 'text').value)) used.add(id);
    }
    const images = Margin.images(session);
    const unused = (images.records.value ?? []).filter((id) => !used.has(id));
    for (const id of unused) await images.remove(id);
    return unused.length;
  },

  // ---- import and export ----------------------------------------------------------------

  /**
   * Notes left by elderberry's Track Notes that Margin has not imported yet:
   * `[{ id, text }]`, only for channels that still exist.
   */
  async trackNotesToImport(session) {
    if (Margin.meta(session).value('import', 'trackNotes').value === true) return [];
    const old = session.storage.context(Margin.TRACK_NOTES);
    await old.load();
    const known = new Set(Margin.channels(session, { includeHidden: true }).map((c) => c.id));
    return (old.records.value ?? [])
      .filter((id) => known.has(id))
      .map((id) => ({ id, text: old.value(id, 'text').value }))
      .filter((n) => typeof n.text === 'string' && n.text.trim() !== '');
  },

  /** Bring Track Notes' notes in, after any note Margin already has. Runs once per session. */
  async importTrackNotes(session, now = Date.now()) {
    const found = await Margin.trackNotesToImport(session);
    for (const { id, text } of found) {
      const mine = Margin.note(session, id).text;
      if (mine.includes(text.trim())) continue;
      await Margin.setText(session, id, mine.trim() ? `${mine.trimEnd()}\n\n${text}` : text, now);
    }
    await Margin.write(Margin.meta(session), 'import', 'trackNotes', true);
    return found.length;
  },

  /** Every note as one markdown document, mix notes first, channels in LUNA's order. */
  exportMarkdown(session) {
    const strip = (t) => t.replace(/!\[([^\]]*)\]\(margin:[^)]*\)/g, '[$1]').trim();
    const parts = [`# ${session.name.value ?? 'Session'}`];
    const mix = Margin.note(session, Margin.MIX_ID).text;
    if (mix.trim()) parts.push(`## Mix notes\n\n${strip(mix)}`);
    for (const ch of Margin.channels(session, { includeHidden: true })) {
      const text = Margin.note(session, ch.id).text;
      if (text.trim()) parts.push(`## ${ch.name.value ?? ch.id}\n\n${strip(text)}`);
    }
    return `${parts.join('\n\n')}\n`;
  },

  // ---- diagnostics ----------------------------------------------------------------------

  /** What LUNA reports as selected, resolved to channels, for the diagnostics strip. */
  selectionReport(session) {
    const describe = (id) => {
      const ch = Margin.channel(session, id);
      return { id, name: ch?.name.value ?? null, kind: ch ? Margin.kind(ch) : 'unknown' };
    };
    const last = session.context.lastSelectedTrack.value;
    return {
      selectionTracks: (session.context.selectionTracks.value ?? []).map(describe),
      lastSelectedTrack: last ? describe(last) : null,
    };
  },

  /**
   * Write strings of each size (in characters) to a scratch storage field, read each back
   * and remove the scratch data. Resolves to `[{ size, ok, ms, error? }]`.
   */
  async storageProbe(session, sizes = [100_000, 500_000, 1_000_000, 4_000_000]) {
    const store = session.storage.context(Margin.PROBE);
    await store.load();
    const results = [];
    for (const size of sizes) {
      const value = 'x'.repeat(size);
      const started = Date.now();
      try {
        await Margin.write(store, 'probe', 'blob', value);
        const back = store.value('probe', 'blob').value;
        results.push({ size, ok: back === value, ms: Date.now() - started });
      } catch (e) {
        results.push({ size, ok: false, ms: Date.now() - started, error: e.code ?? e.message });
      }
    }
    await store.clear().catch(() => {});
    return results;
  },
};

globalThis.Margin = Margin;
