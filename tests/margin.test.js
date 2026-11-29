// Runs against Luna.MockEngine: no LUNA needed. `npm test`.
import { describe, expect, it } from 'vitest';
import { Luna } from '@uaudio/luna-builder-sdk';

globalThis.Luna = Luna; // the page's scripts are classic scripts that read the Luna global
await import('../markdown.js');
await import('../logic.js');
const Margin = globalThis.Margin;

const CTX = '/sessions/abc/contexts/main';

async function connected() {
  const engine = new Luna.MockEngine();
  engine.addSession('abc', { name: 'Demo', tracks: ['Vocal', 'Bass', 'Drums'] });
  engine.addBus('abc', 'verb', { name: 'Verb', busType: 'aux' });
  engine.addBus('abc', 'drumbus', { name: 'Drum Bus', busType: 'aux' });
  engine.setValue('/sessions/abc/buses/drumbus', 'folder_mode', 'summing');
  await engine.settled();
  const luna = await Luna.connect({ port_: engine.port() });
  const session = await luna.session();
  await Margin.load(session);
  return { engine, luna, session };
}

async function select(engine, ids, last = ids[0] ?? null) {
  engine.setValue(CTX, 'selection_tracks', ids);
  engine.setValue(CTX, 'last_selected_track', last);
  await engine.settled();
}

describe('channels', () => {
  it('lists tracks and aux buses, the master last, and no cue buses', async () => {
    const { session } = await connected();
    const list = Margin.channels(session).map((c) => [c.name.value, Margin.kind(c)]);
    expect(list.at(-1)).toEqual(['Main Output', 'master']);
    expect(list).toContainEqual(['Verb', 'bus']);
    expect(list).toContainEqual(['Drum Bus', 'folder']);
    expect(list).toContainEqual(['Vocal', 'track']);
    expect(list.some(([n]) => n.startsWith('CUE'))).toBe(false);
  });

  it('follows a selection that holds a bus', async () => {
    const { engine, session } = await connected();
    await select(engine, ['verb', 'Vocal'], 'verb');
    expect(Margin.selectedIds(session)).toEqual(['verb', 'Vocal']);
    const rows = Margin.rows(session, { mode: 'selected' });
    expect(rows.map((r) => r.name).sort()).toEqual(['Verb', 'Vocal']);
    expect(rows.find((r) => r.id === 'verb')).toMatchObject({ kind: 'bus', focused: true });
  });

  it('falls back to the last clicked channel when nothing is selected', async () => {
    const { engine, session } = await connected();
    await select(engine, [], `master_abc`);
    expect(Margin.selectedIds(session)).toEqual(['master_abc']);
  });

  it('ignores ids that are not user channels', async () => {
    const { engine, session } = await connected();
    await select(engine, ['cue1_abc', 'nope'], null);
    expect(Margin.selectedIds(session)).toEqual([]);
  });

  it('selects a channel in LUNA', async () => {
    const { engine, session } = await connected();
    await Margin.select(session, 'verb');
    await engine.settled();
    expect(engine.value(CTX, 'selection_tracks')).toEqual(['verb']);
    expect(engine.value(CTX, 'last_selected_track')).toBe('verb');
  });
});

describe('notes', () => {
  it('saves a note for a track and a bus, with when it changed', async () => {
    const { engine, session } = await connected();
    await Margin.setText(session, 'Vocal', 'de-ess the S at 1:12', 1000);
    await Margin.setText(session, 'verb', '- [ ] shorten the tail', 2000);
    await engine.settled();
    expect(Margin.note(session, 'Vocal')).toEqual({ text: 'de-ess the S at 1:12', collapsed: false, updated: 1000 });
    expect(Margin.note(session, 'verb').updated).toBe(2000);
    expect(Margin.rows(session, { mode: 'noted' }).map((r) => r.id).sort()).toEqual(['Vocal', 'verb']);
  });

  it('keeps notes out of the undo history', async () => {
    const { engine, session } = await connected();
    await Margin.setText(session, 'Vocal', 'hello');
    await engine.settled();
    const storageWrites = engine.requests.filter((r) => r.path.includes('/storage/'));
    expect(storageWrites.length).toBeGreaterThan(0);
    expect(storageWrites.every((r) => r.data?.undoable !== true)).toBe(true);
  });

  it('keeps a mix note apart from the channels', async () => {
    const { engine, session } = await connected();
    await Margin.setText(session, Margin.MIX_ID, 'Client wants the vocal louder');
    await engine.settled();
    expect(Margin.mixRow(session)).toMatchObject({ name: 'Mix notes', hasNote: true });
    expect(Margin.rows(session, { mode: 'all' }).some((r) => r.id === Margin.MIX_ID)).toBe(false);
  });

  it('folds a pad', async () => {
    const { engine, session } = await connected();
    await Margin.setCollapsed(session, 'Bass', true);
    await engine.settled();
    expect(Margin.note(session, 'Bass').collapsed).toBe(true);
  });

  it('searches names and notes across every channel', async () => {
    const { engine, session } = await connected();
    await Margin.setText(session, 'Bass', 'Try the 1176 instead');
    await engine.settled();
    expect(Margin.rows(session, { mode: 'selected', query: '1176' }).map((r) => r.id)).toEqual(['Bass']);
    expect(Margin.rows(session, { mode: 'selected', query: 'verb' }).map((r) => r.id)).toEqual(['verb']);
  });

  it('previews the first line without markdown', () => {
    expect(Margin.preview('\n- [ ] **fix** the `snare`\nmore')).toBe('fix the snare');
    expect(Margin.preview('## Vocal chain')).toBe('Vocal chain');
  });

  it('exports every note as markdown', async () => {
    const { engine, session } = await connected();
    await Margin.setText(session, Margin.MIX_ID, 'v2 for the client');
    await Margin.setText(session, 'verb', 'darker ![eq](margin:img1)');
    await engine.settled();
    const md = Margin.exportMarkdown(session);
    expect(md).toContain('# Demo');
    expect(md).toContain('## Mix notes\n\nv2 for the client');
    expect(md).toContain('## Verb\n\ndarker [eq]');
  });
});

describe('images', () => {
  const PNG = 'data:image/png;base64,iVBORw0KGgo=';

  it('stores an image and resolves it for a note', async () => {
    const { engine, session } = await connected();
    const id = await Margin.addImage(session, 'Vocal', PNG, 5);
    await engine.settled();
    expect(Margin.imageUrl(session, id)).toBe(PNG);
    expect(Margin.imageMarkdown(id, 'eq')).toBe(`![eq](margin:${id})`);
  });

  it('refuses something that is not an image, or too big', async () => {
    const { session } = await connected();
    await expect(Margin.addImage(session, 'Vocal', 'hello')).rejects.toThrow();
    await expect(Margin.addImage(session, 'Vocal', `data:image/png;base64,${'A'.repeat(Margin.IMAGE_MAX_BYTES)}`)).rejects.toThrow(/too large/);
  });

  it('removes images no note uses', async () => {
    const { engine, session } = await connected();
    const kept = await Margin.addImage(session, 'Vocal', PNG);
    const dropped = await Margin.addImage(session, 'Vocal', PNG);
    await Margin.setText(session, 'Vocal', `look ${Margin.imageMarkdown(kept)}`);
    await engine.settled();
    expect(await Margin.removeUnusedImages(session)).toBe(1);
    await engine.settled();
    expect(Margin.imageUrl(session, kept)).toBe(PNG);
    expect(Margin.imageUrl(session, dropped)).toBe(null);
  });
});

describe('Track Notes import', () => {
  it('brings old notes in once, after any Margin note', async () => {
    const { engine, session } = await connected();
    const old = session.storage.context(Margin.TRACK_NOTES);
    await old.load();
    await old.add('Vocal', 'text', 'from track notes');
    await old.add('Gone', 'text', 'a deleted track');
    await Margin.setText(session, 'Vocal', 'mine');
    await engine.settled();
    expect((await Margin.trackNotesToImport(session)).map((n) => n.id)).toEqual(['Vocal']);
    expect(await Margin.importTrackNotes(session)).toBe(1);
    await engine.settled();
    expect(Margin.note(session, 'Vocal').text).toBe('mine\n\nfrom track notes');
    expect(await Margin.trackNotesToImport(session)).toEqual([]);
  });
});

describe('diagnostics', () => {
  it('reports what is selected', async () => {
    const { engine, session } = await connected();
    await select(engine, ['verb', 'mystery'], 'verb');
    expect(Margin.selectionReport(session)).toEqual({
      selectionTracks: [
        { id: 'verb', name: 'Verb', kind: 'bus' },
        { id: 'mystery', name: null, kind: 'unknown' },
      ],
      lastSelectedTrack: { id: 'verb', name: 'Verb', kind: 'bus' },
    });
  });

  it('probes storage sizes and cleans up', async () => {
    const { engine, session } = await connected();
    const results = await Margin.storageProbe(session, [1000, 50_000]);
    await engine.settled();
    expect(results.map((r) => r.ok)).toEqual([true, true]);
    // LUNA pushes nothing for a removal (fact 129), so ask the engine itself.
    expect(engine.has(`/sessions/abc/storage/${Margin.PROBE}/probe`)).toBe(false);
  });
});

describe('preview of Obsidian notes', () => {
  it('drops quote and callout markers', () => {
    expect(Margin.preview('>[!Success] Goals\n>- more')).toBe('Goals');
    expect(Margin.preview('> - quoted item')).toBe('quoted item');
  });
});
