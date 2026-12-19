# Margin

Notes for every track and bus in LUNA, in the side panel next to the Timeline or Mixer.

- **Tracks and buses.** Audio and instrument tracks, aux buses, folders and the master bus
  each get their own note. A **Mix notes** pad at the top holds notes for the whole mix.
- **Follows LUNA's selection**, or shows **every channel with a note**, or **every channel**.
  The search field looks through every name and note.
- **Formatted while you write.** A note is shown block by block (a paragraph, list, callout
  or table), as in Obsidian's live preview. Click a block and only that block turns back
  into Markdown; ↑ and ↓ move between blocks, Esc finishes. **Edit as Markdown** opens the
  whole note at once.
- **Markdown.** `**bold**`, `*italic*`, `# headings`, lists, `> quotes`, `` `code` ``, and
  `- [ ]` checklists you can tick in the panel, Obsidian callouts (`> [!tip] Title`, folding
  with `-` or `+`), pipe tables, `==highlights==` and `[[wiki links]]`. A pad's header counts open and done items.
- **Tables.** **+ Row** and **+ Column** under a table add to its end. Right-click a cell to
  insert a row above or below it, a column left or right of it, or delete its row or column.
  A deletion can be undone from the message that follows it.
- **Images.** Paste a screenshot or drop an image onto a pad. It is shrunk to fit
  1600 px and about 600 KB, and saved in the session.
- **Saved in the session.** Notes travel with the session to another computer. They never
  go into LUNA's undo history, so ⌘Z only undoes your mix.
- **◎** on a pad's header selects that track or bus in LUNA.
- **⋯ menu:** collapse or expand all, **Text size** (85% to 200%, remembered for every
  session; it scales all of Margin's text and the rows that hold it, like a root font size), copy every note as one Markdown document (for a
  revision email), import notes from Markdown, import notes from elderberry's Track Notes, remove images no note uses,
  and Diagnostics.
- **Import from Markdown.** Paste or drop a document in the format **Copy all notes as
  Markdown** makes. Each `## Name` section replaces the note of the channel with that name,
  so notes kept elsewhere (an Obsidian vault, a template's notes) can be brought in at once.
  Margin shows what will change before anything is written. A `##` line that names no
  channel stays inside the note above it. When channels share a name, sections go first to
  the ones that already have a note, in LUNA's order.

## Install

**[Download the latest release](https://github.com/midfield23/Margin/releases/latest)**, then double-click `Margin.lunaaddon`. LUNA installs it.

Requires LUNA 3.1.2 or later. In a session choose **Add Ons > Browsers > Margin** (Timeline
or Mixer page). Margin can also open as a floating window, if your LUNA lets you move an
Add On between hosts.

## Develop

Built with Universal Audio's LUNA Builder SDK, expected at `~/luna-builder-sdk` (built,
with `dist/`). From this folder:

```sh
npm install
npm run vendor            # copy the SDK's script-tag bundle into vendor/
npm test                  # against the SDK's mock engine; LUNA is not needed
npx ua-builder serve      # http://localhost:8790/ ; with LUNA running it shows live data
npx ua-builder install    # link this folder into LUNA's Add Ons folder
npx ua-builder pack       # build Margin.lunaaddon
```

| File | Purpose |
|---|---|
| `manifest.json` | What LUNA reads: id, side-panel target, entry page. |
| `index.html` | The page and its styles. |
| `markdown.js` | A small, safe Markdown renderer (escapes everything; no network). |
| `logic.js` | Channels, selection, notes, images, import and export. No DOM; the tests cover it. |
| `main.js` | DOM wiring: connect, follow the session and selection, render, edit, save. |
| `tests/` | Vitest against `Luna.MockEngine`. |

### Storage

Session storage, never undoable:

| Context | Record | Fields |
|---|---|---|
| `com.tobaccoroadstudios.margin.notes` | channel id, or `mix` | `text`, `collapsed`, `updated` |
| `com.tobaccoroadstudios.margin.images` | image id | `data` (a `data:` URL), `owner`, `bytes`, `added` |
| `com.tobaccoroadstudios.margin.meta` | `import` | `trackNotes` |

A note shows an image with `![alt](margin:<image id>)`.

### Checked in LUNA

- Buses, folders and the master bus: Margin follows LUNA's selection to each of them, on the
  Timeline and on the Mixer.
- Session storage took test values of 0.1, 0.5, 1 and 4 MB (**⋯ > Diagnostics > Test storage
  sizes**). Pasted images are kept to about 600 KB, well inside that.

## Licence

Margin is free software under the [GNU General Public License v3.0](LICENSE). See [NOTICE](NOTICE) for trademarks and credits. The package also includes UA's LUNA Builder SDK bundle (`vendor/luna.global.js`), which is under the Apache License 2.0. Its `LICENSE` and `NOTICE` ship beside it in `vendor/`.

## Credits

Built with [UA's LUNA Builder SDK](https://github.com/uaudio-labs/luna-builder-sdk). The Markdown follows Obsidian's flavour. Margin can import notes left by elderberry's Track Notes add-on, and contains none of its code. Made by John Mulholland at [Tobacco Road Studios](https://tobaccoroadstudios.com).
