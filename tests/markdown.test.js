import { describe, expect, it } from 'vitest';

await import('../markdown.js');
const md = globalThis.MarginMarkdown;

describe('markdown', () => {
  it('escapes HTML in notes', () => {
    expect(md.render('<script>alert(1)</script>')).toBe('<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>');
    expect(md.render('![x"><img onerror=1>](margin:a)', { imageUrl: () => null })).not.toContain('<img onerror');
  });

  it('turns <br> into a line break and nothing else', () => {
    expect(md.render('| a | b |\n|---|---|\n| bloom <br> | one<br>two<br> |')).toContain('<td>bloom</td><td>one<br>two</td>');
    expect(md.render('x<BR/>y<br />z')).toBe('<p>x<br>y<br>z</p>');
    expect(md.render('`a<br>b`')).toBe('<p><code>a&lt;br&gt;b</code></p>');
    expect(md.render('<br onclick=1>')).toBe('<p>&lt;br onclick=1&gt;</p>');
  });

  it('renders inline formatting', () => {
    expect(md.render('**loud** and *soft* and `1176` and ~~old~~')).toBe(
      '<p><strong>loud</strong> and <em>soft</em> and <code>1176</code> and <del>old</del></p>',
    );
    expect(md.render('`**not bold**`')).toBe('<p><code>**not bold**</code></p>');
  });

  it('renders headings, lists, quotes and rules', () => {
    expect(md.render('# Vocal')).toBe('<h3>Vocal</h3>');
    expect(md.render('- one\n- two')).toBe('<ul><li data-line="0">one</li><li data-line="1">two</li></ul>');
    expect(md.render('1. one\n2. two')).toBe('<ol><li data-line="0">one</li><li data-line="1">two</li></ol>');
    expect(md.render('> client said')).toBe('<blockquote><p>client said</p></blockquote>');
    expect(md.render('a\n---\nb')).toBe('<p>a</p><hr><p>b</p>');
  });

  it('renders checklists that know their source line', () => {
    const html = md.render('Todo\n- [ ] ride\n- [x] kick');
    expect(html).toContain('<input type="checkbox" data-line="1">');
    expect(html).toContain('data-line="2" checked');
    expect(md.toggleTask('- [ ] ride\n- [x] kick', 0)).toBe('- [x] ride\n- [x] kick');
    expect(md.toggleTask('- [ ] ride\n- [x] kick', 1)).toBe('- [ ] ride\n- [ ] kick');
    expect(md.toggleTask('plain', 0)).toBe('plain');
    expect(md.taskCounts('- [ ] a\n- [x] b\n- [X] c')).toEqual({ open: 1, done: 2 });
  });

  it('keeps fenced code as it is', () => {
    expect(md.render('```\n**x** <y>\n```')).toBe('<pre><code>**x** &lt;y&gt;</code></pre>');
  });

  it('resolves margin images through the caller', () => {
    const html = md.render('![eq curve](margin:img1)', { imageUrl: (id) => (id === 'img1' ? 'data:image/png;base64,AA==' : null) });
    expect(html).toContain('<img class="note-img" src="data:image/png;base64,AA==" alt="eq curve" data-image="img1">');
    expect(md.render('![x](margin:nope)', { imageUrl: () => null })).toContain('image not found');
    expect(md.imageIds('a ![](margin:one) b ![x](margin:two)')).toEqual(['one', 'two']);
  });

  it('shows links as text, never as a link out of LUNA', () => {
    expect(md.render('[UA](https://uaudio.com)')).toBe('<p><span class="link" title="https://uaudio.com">UA</span></p>');
  });
});

describe('Obsidian flavour', () => {
  const note = [
    '0 to +0.5 VU', // 0
    '', // 1
    '>[!Success] Goals', // 2
    '>- Cohesive kit', // 3
    '>- [ ] check the snare', // 4
    '', // 5
    '> [!Example]- Usage', // 6
    '>- Let the bus comp glue', // 7
    '', // 8
    '| Situation | Bus |', // 9
    '|---|------|', // 10
    '| Need bigger hits | PUNCH |', // 11
    '| Gritty | DIRT 1 |', // 12
  ].join('\n');
  const html = md.render(note);

  it('renders callouts with lists inside, folding with - or +', () => {
    expect(html).toContain('<div class="callout callout-success"><div class="callout-title">Goals</div><div class="callout-body"><ul><li data-line="3">Cohesive kit</li>');
    expect(html).toContain('<details class="callout callout-example"><summary class="callout-title">Usage</summary>');
  });

  it('keeps checklist lines right inside callouts', () => {
    expect(html).toContain('data-line="4"');
    expect(md.toggleTask(note, 4).split('\n')[4]).toBe('>- [x] check the snare');
    expect(md.taskCounts(note)).toEqual({ open: 1, done: 0 });
  });

  it('renders pipe tables', () => {
    expect(html).toContain('<thead><tr><th>Situation</th><th>Bus</th></tr></thead>');
    expect(html).toContain('<tr><td>Need bigger hits</td><td>PUNCH</td></tr><tr><td>Gritty</td><td>DIRT 1</td></tr>');
  });

  it('renders a plain quote holding a list, highlights and wiki links', () => {
    expect(md.render('> - one\n> - two')).toBe('<blockquote><ul><li data-line="0">one</li><li data-line="1">two</li></ul></blockquote>');
    expect(md.render('==hot== [[Drum Bus|bus]]')).toBe('<p><mark>hot</mark> <span class="link" title="Drum Bus">bus</span></p>');
  });
});

describe('blocks', () => {
  const note = ['Intro line', 'still intro', '', '- a', '- [ ] b', '', '> [!tip] T', '> body', '| x | y |', '|---|---|', '| 1 | 2 |', '## Head', '```', 'code', '```', '---', 'end'].join('\n');

  it('splits a note the way it renders', () => {
    expect(md.blocks(note).map((b) => [b.start, b.end, b.kind])).toEqual([
      [0, 1, 'paragraph'],
      [3, 4, 'list'],
      [6, 7, 'quote'],
      [8, 10, 'table'],
      [11, 11, 'heading'],
      [12, 14, 'code'],
      [15, 15, 'rule'],
      [16, 16, 'paragraph'],
    ]);
    expect(md.blocks('')).toEqual([]);
  });

  it('renders one block with its source line numbers', () => {
    expect(md.renderRange(note, 3, 4)).toContain('<input type="checkbox" data-line="4">');
    expect(md.renderRange(note, 8, 10)).toContain('<td>1</td>');
  });
});

describe('lazy continuation', () => {
  const note = '#### Techniques\n> [!Quote]  Lo-Fi Reduction\nBitcrush an overly boomy element\nto ~33kHz/13-bit\n\nAfter';

  it('keeps a plain line after a callout title inside the callout', () => {
    const html = md.render(note);
    expect(html).toContain('<div class="callout callout-quote"><div class="callout-title">Lo-Fi Reduction</div><div class="callout-body"><p>Bitcrush an overly boomy element<br>to ~33kHz/13-bit</p></div></div>');
    expect(html).toContain('<p>After</p>');
    expect(md.blocks(note).map((b) => [b.start, b.end, b.kind])).toEqual([[0, 0, 'heading'], [1, 3, 'quote'], [5, 5, 'paragraph']]);
  });

  it('does not pull a list or a heading into a quote', () => {
    expect(md.blocks('> quoted\n- item').map((b) => b.kind)).toEqual(['quote', 'list']);
    expect(md.blocks('> quoted\n## Head').map((b) => b.kind)).toEqual(['quote', 'heading']);
  });
});

describe('line endings', () => {
  it('reads notes with Windows line endings', () => {
    expect(md.render('# Head\r\n> [!tip] T\r\nbody')).toBe('<h3>Head</h3><div class="callout callout-tip"><div class="callout-title">T</div><div class="callout-body"><p>body</p></div></div>');
  });
});
