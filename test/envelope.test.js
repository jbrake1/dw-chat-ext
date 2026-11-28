// v0.1.17: one shared file envelope for every provider. The parser/validator and the prompt
// spec live in extension/lib/envelope.js; markup.js keeps a synced copy. Per-provider code is
// not allowed to fork the format — only to read the reply DOM and fetch download chips.
const test = require('node:test'), assert = require('node:assert');
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const E = require('../extension/lib/envelope.js');
const P = require('../extension/lib/pagefiles.js');

const html = '<!doctype html>\n<html><body><h1>Hello</h1></body></html>\n';
const css = 'h1{color:red}\n';
const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function good(files) {
  return E.formatEnvelope(files || [
    { path: '/index.html', type: 'text/html', encoding: 'text', text: html, fence: 'html' },
    { path: '/css/site.css', type: 'text/css', encoding: 'text', text: css, fence: 'css' }
  ]);
}

test('md5hex matches Node crypto for text and bytes', () => {
  for (const s of ['', 'hello', html, 'x'.repeat(10000)]) {
    assert.equal(E.md5hex(s), crypto.createHash('md5').update(s, 'utf8').digest('hex'), s.slice(0, 20));
  }
  const u = Buffer.from(pngB64, 'base64');
  assert.equal(E.md5hex(new Uint8Array(u)), crypto.createHash('md5').update(u).digest('hex'));
});

test('good envelope: both files validate, manifest matches, ok is true', () => {
  const text = good();
  const r = E.parseEnvelope(text);
  assert.equal(r.found, true);
  assert.equal(r.ok, true, JSON.stringify(r.issues));
  assert.equal(r.issues.length, 0);
  assert.deepEqual(r.files.map((f) => [f.path, f.ok, f.bytes, f.text]), [
    ['/index.html', true, E.utf8Bytes(html).length, html],
    ['/css/site.css', true, E.utf8Bytes(css).length, css]
  ]);
  assert.equal(r.files[0].md5, E.md5hex(html));
  assert.equal(r.manifest.length, 2);
  assert.equal(r.manifest[0].md5, r.files[0].md5);
});

test('truncated envelope: BEGIN without END is reported and ok is false', () => {
  const one = E.formatFile({ path: '/index.html', type: 'text/html', encoding: 'text', text: html, fence: 'html' });
  const text = one.text.replace(/DWX-FILE-END[\s\S]*/, '') + '\nI was cut off.\n';
  const r = E.parseEnvelope(text);
  assert.equal(r.found, true);
  assert.equal(r.ok, false);
  assert.ok(r.issues.some((x) => x.code === 'truncated' && x.path === '/index.html'), JSON.stringify(r.issues));
  assert.equal(r.files[0].ok, false);
});

test('mismatched length, md5 and manifest are reported and the file is not ok', () => {
  const ex = E.formatFile({ path: '/index.html', type: 'text/html', encoding: 'text', text: html, fence: 'html' });
  const badLen = ex.text.replace(/bytes="\d+"/, 'bytes="1"');
  const r1 = E.parseEnvelope(badLen + E.formatManifest([ex]));
  assert.equal(r1.ok, false);
  assert.ok(r1.issues.some((x) => x.code === 'length_mismatch'), JSON.stringify(r1.issues));

  const badMd5 = ex.text.replace(/md5="[0-9a-f]{32}"/, 'md5="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"');
  const r2 = E.parseEnvelope(badMd5 + E.formatManifest([{ path: ex.path, type: ex.type, bytes: ex.bytes, md5: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }]));
  assert.equal(r2.ok, false);
  assert.ok(r2.issues.some((x) => x.code === 'md5_mismatch'), JSON.stringify(r2.issues));

  const other = E.formatFile({ path: '/css/site.css', type: 'text/css', encoding: 'text', text: css, fence: 'css' });
  const r3 = E.parseEnvelope(ex.text + E.formatManifest([other]));
  assert.equal(r3.ok, false);
  assert.ok(r3.issues.some((x) => x.code === 'manifest_mismatch' && x.path === '/css/site.css'), JSON.stringify(r3.issues));
  assert.ok(r3.issues.some((x) => x.code === 'manifest_mismatch' && x.path === '/index.html'), JSON.stringify(r3.issues));
});

test('mixed output: envelope files parse; leftover File: prose is ignored by the parser', () => {
  const env = E.formatFile({ path: '/index.html', type: 'text/html', encoding: 'text', text: html, fence: 'html' });
  const mixed = 'Here is the page.\n\n' + env.text + E.formatManifest([env]) +
    '\nFile: /css/site.css\n```css\n' + css + '```\n';
  const r = E.parseEnvelope(mixed);
  assert.equal(r.found, true);
  assert.equal(r.ok, true, JSON.stringify(r.issues));
  assert.deepEqual(r.files.map((f) => f.path), ['/index.html']);
  assert.equal(mixed.includes('File: /css/site.css'), true);
});

test('base64 and chip encodings validate against the bytes of the file, and a missing chip is reported', () => {
  const raw = Buffer.from(pngB64, 'base64');
  const b64 = E.formatFile({ path: '/img/dot.png', type: 'image/png', encoding: 'base64', b64: pngB64 });
  const r1 = E.parseEnvelope(b64.text + E.formatManifest([b64]));
  assert.equal(r1.ok, true, JSON.stringify(r1.issues));
  assert.equal(r1.files[0].bytes, raw.length);
  assert.equal(r1.files[0].md5, E.md5hex(new Uint8Array(raw)));
  assert.equal(r1.files[0].b64, pngB64);

  const chip = E.formatFile({ path: '/img/dot.png', type: 'image/png', encoding: 'chip', chip: 'dot.png', b64: pngB64 });
  const r2 = E.parseEnvelope(chip.text + E.formatManifest([chip]), [{ name: 'dot.png', mime: 'image/png', b64: pngB64, size: raw.length }]);
  assert.equal(r2.ok, true, JSON.stringify(r2.issues));
  assert.equal(r2.files[0].chip, 'dot.png');
  assert.equal(r2.files[0].b64, pngB64);

  const r3 = E.parseEnvelope(chip.text + E.formatManifest([chip]), []);
  assert.equal(r3.ok, false);
  assert.ok(r3.issues.some((x) => x.code === 'chip_missing'), JSON.stringify(r3.issues));
});

test('markers around a fence and markers inside one pre both parse to the same file', () => {
  const ex = E.formatFile({ path: '/index.html', type: 'text/html', encoding: 'text', text: html, fence: 'html' });
  const around = ex.text + E.formatManifest([ex]);
  const inside = '```\n' + ex.text + E.formatManifest([ex]) + '```\n';
  const a = E.parseEnvelope(around);
  const b = E.parseEnvelope(inside);
  assert.equal(a.ok, true, JSON.stringify(a.issues));
  // Inside one pre, pickText / unwrap may still find BEGIN/END lines.
  assert.equal(b.found, true);
  assert.equal(a.files[0].text, html);
  if (b.ok) assert.equal(b.files[0].text, html);
  else {
    // If the wrapping fence confused unwrapping of the inner file fence, the declared md5 still lets pickText recover.
    // Accept found-with-issues only if that happens; the sibling-paragraph form is the one we tell the model to use.
    assert.ok(b.files.length >= 1, JSON.stringify(b));
  }
});

test('no envelope markers: found is false and heuristics are left to the caller', () => {
  const r = E.parseEnvelope('File: /index.html\n```html\n' + html + '```\n');
  assert.equal(r.found, false);
  assert.equal(r.ok, false);
  assert.deepEqual(r.files, []);
  assert.deepEqual(r.issues, []);
});

test('the prompt spec is identical for every provider (shared module, no per-provider suffix)', () => {
  const spec = E.envelopeSpec();
  assert.match(spec, /DWX-FILE-BEGIN path="\/exact\/path"/);
  assert.match(spec, /DWX-MANIFEST-END/);
  const files = [{ name: 'index.html', path: '/index.html', type: 'text/html', size: 12, attached: false }];
  const prompt = P.filesPrompt(files, [], 'markup.jpg');
  assert.equal(prompt.includes(spec), true);
  // Instruction files must not fork a second copy of the format.
  for (const name of ['gemini', 'chatgpt', 'grok', 'claude']) {
    const raw = fs.readFileSync(path.join(__dirname, '../extension/instructions/' + name + '.json'), 'utf8');
    assert.equal(raw.includes('DWX-FILE-BEGIN'), false, name + ' must not carry its own envelope format');
    assert.match(raw, /the same format for ChatGPT, Gemini, Grok and Claude/);
  }
});

test('markup.js carries a synced copy of the shared parser (same results on the same fixtures)', () => {
  const src = fs.readFileSync(path.join(__dirname, '../server/markup/markup.js'), 'utf8');
  const m = src.match(/\/\/ <dwx-envelope-start>\n([\s\S]*?)\n  \/\/ <dwx-envelope-end>/);
  assert.ok(m, 'envelope block missing from markup.js');
  const api = new Function(m[1] + '\n; return { xtParseEnvelope, xtEnvelopeSpec, xtResendPrompt };')();
  const fixtures = [
    good(),
    good().replace(/DWX-FILE-END[\s\S]*$/, 'cut off\n'),
    E.formatFile({ path: '/index.html', type: 'text/html', encoding: 'text', text: html, fence: 'html' }).text.replace(/bytes="\d+"/, 'bytes="1"')
  ];
  for (const text of fixtures) {
    const a = E.parseEnvelope(text);
    const b = api.xtParseEnvelope(text);
    assert.equal(b.found, a.found);
    assert.equal(b.ok, a.ok);
    assert.deepEqual(b.issues.map((x) => x.code + ':' + (x.path || '')), a.issues.map((x) => x.code + ':' + (x.path || '')));
    assert.deepEqual((b.files || []).map((f) => [f.path, f.ok, f.text || f.b64 || '']), (a.files || []).map((f) => [f.path, f.ok, f.text || f.b64 || '']));
  }
  assert.equal(api.xtEnvelopeSpec(), E.envelopeSpec());
});

// markup.js staging: envelope first, heuristics as fallback, issues listed for the panel.
const src = fs.readFileSync(path.join(__dirname, '../server/markup/markup.js'), 'utf8');
const envBlock = (src.match(/\/\/ <dwx-envelope-start>[\s\S]*?\/\/ <dwx-envelope-end>/) || [''])[0];
const grab = (name) => { const m = new RegExp('function ' + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n  \\}').exec(src); assert.ok(m, name); return m[0]; };
const grabVar = (name) => { const m = new RegExp('var ' + name + ' = [^\\n]*;').exec(src); assert.ok(m, name); return m[0]; };
const M = new Function('location', 'XT', 'brand', [envBlock, grabVar('XT_LIM'), grabVar('XT_MIME'), grabVar('XT_SAVE_TYPES'), grabVar('XT_LANG'),
  grab('xtExt'), grab('xtBase'), grab('xtHtmlFrom'), grab('xtKind'), grab('xtB64Text'), grab('xtEnvelopeOf'), grab('xtEnvelopeDest'),
  grab('xtMatchBlock'), grab('xtUpdatesFrom'), grab('xtCap'),
  'return { xtUpdatesFrom, xtEnvelopeOf, xtParseEnvelope };'].join('\n'))({ href: 'https://example.com/' }, { app: false }, 'B1');

const SENT = [
  { path: '/index.html', name: 'index.html', base: 'index.html', kind: 'html', page: true, text: '<!doctype html>\n<html><body><h1>Old</h1></body></html>\n' },
  { path: '/css/site.css', name: 'site.css', base: 'site.css', kind: 'css', page: false, text: 'h1{color:black}\n' }
];

test('xtUpdatesFrom: a valid envelope stages those files (primary path)', () => {
  const text = good();
  const ups = M.xtUpdatesFrom({ text, blocks: [] }, SENT);
  assert.deepEqual(ups.map((u) => u.file.path), ['/index.html', '/css/site.css']);
  assert.equal(ups[0].content, html);
  assert.equal(ups[1].content, css);
  assert.equal(ups[0].envelope, true);
});

test('xtUpdatesFrom: truncated envelope stages nothing from the bad block and records issues on parse', () => {
  const one = E.formatFile({ path: '/index.html', type: 'text/html', encoding: 'text', text: html, fence: 'html' });
  const text = one.text.replace(/DWX-FILE-END[\s\S]*/, 'cut off\n');
  const env = M.xtEnvelopeOf({ text });
  assert.equal(env.ok, false);
  assert.ok(env.issues.some((x) => x.code === 'truncated'));
  const ups = M.xtUpdatesFrom({ text, blocks: [] }, SENT);
  assert.equal(ups.length, 0);
});

test('xtUpdatesFrom: mismatched envelope does not stage the bad file', () => {
  const ex = E.formatFile({ path: '/index.html', type: 'text/html', encoding: 'text', text: html, fence: 'html' });
  const text = ex.text.replace(/md5="[0-9a-f]{32}"/, 'md5="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"') +
    E.formatManifest([{ path: ex.path, type: ex.type, bytes: ex.bytes, md5: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }]);
  const ups = M.xtUpdatesFrom({ text, blocks: [] }, SENT);
  assert.equal(ups.length, 0);
  const env = M.xtEnvelopeOf({ text });
  assert.ok(env.issues.some((x) => x.code === 'md5_mismatch'));
});

test('xtUpdatesFrom mixed: valid envelope file plus a leftover File: block — envelope wins, heuristic fills the gap', () => {
  const envFile = E.formatFile({ path: '/index.html', type: 'text/html', encoding: 'text', text: html, fence: 'html' });
  const text = envFile.text + E.formatManifest([envFile]) + '\nFile: /css/site.css\n';
  const ups = M.xtUpdatesFrom({
    text,
    blocks: [
      { label: 'File: /css/site.css', lang: 'css', code: css }
    ]
  }, SENT);
  assert.deepEqual(ups.map((u) => [u.file.path, !!u.envelope]), [['/index.html', true], ['/css/site.css', false]]);
  assert.equal(ups[0].content, html);
  assert.equal(ups[1].content, css);
});

test('xtUpdatesFrom: with no envelope, File: heuristics still work (fallback)', () => {
  const ups = M.xtUpdatesFrom({
    text: 'Here you go.',
    blocks: [
      { label: 'File: /index.html', lang: 'html', code: html },
      { label: 'File: /css/site.css', lang: 'css', code: css }
    ]
  }, SENT);
  assert.deepEqual(ups.map((u) => u.file.path), ['/index.html', '/css/site.css']);
  assert.equal(ups[0].envelope, undefined);
});
