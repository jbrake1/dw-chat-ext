// v0.1.18: the Grok report. Grok put the page in the envelope, generated a picture and showed it as "image.jpg", and linked
// /workspace/artifacts/how-it-works-bg.jpg (not a real URL). Nothing was staged for the picture, so the page's background
// link was MISSING and Publish was blocked. These tests cover: finding such chips and links in the latest reply for every
// provider, pairing the generic name with the name the reply gave it, staging by envelope chip block, by alias, and by
// filling a missing link, and the shared prompt telling every AI to write a chip block.
const test = require('node:test'), assert = require('node:assert');
const fs = require('fs'), path = require('path');
const { dom } = require('./helpers.js');
const A = require('../extension/lib/assets.js');
const E = require('../extension/lib/envelope.js');
const I = require('../extension/lib/interpreter.js');
const instr = (n) => JSON.parse(fs.readFileSync(path.join(__dirname, '../extension/instructions/' + n + '.json'), 'utf8'));

const JPG = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0, 0x10, 0x4A, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xFF, 0xD9]);
const PNG = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0]);
function mockFetch(win, table) {
  win.fetch = async (u) => {
    const hit = Object.keys(table).find((k) => String(u).indexOf(k) === 0);
    if (!hit) return { ok: false, status: 404 };
    const buf = table[hit];
    return { ok: true, status: 200, headers: { get: () => 'image/jpeg' }, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length) };
  };
  return win;
}
const grokReply = (extra = '') => '<div id="response-1" class="items-start"><div class="response-content-markdown">' +
  '<p>Done. Save the image as assets/img/how-it-works-bg.jpg (or update the background URL if you use a different path).</p>' + extra + '</div></div>';

test('Grok: a generated "image.jpg" chip plus a /workspace/artifacts/ link is read as ONE file with both names', async () => {
  const win = mockFetch(dom(grokReply(
    '<p><a href="/workspace/artifacts/how-it-works-bg.jpg">/workspace/artifacts/how-it-works-bg.jpg</a></p>' +
    '<p><a href="https://assets.grok.com/users/u/generated/g1/image.jpg" download="image.jpg">image.jpg</a></p>'), { url: 'https://grok.com/chat/c1' }),
  { 'https://assets.grok.com/users/u/generated/g1/image.jpg': JPG });
  const r = await A.collectAssets(win, win.document, instr('grok'), 0, {});
  assert.deepEqual(r.assets.map((a) => a.name), ['image.jpg']);
  assert.deepEqual(r.assets[0].aliases, ['how-it-works-bg.jpg']);
  assert.deepEqual(r.missed, [], 'the unreadable artifact link is the same file, not a miss');
  assert.ok(r.seen.length >= 2 && r.seen.some((s) => s.got), 'diagnostics list what was looked at');
});

test('Grok: a generated picture with no usable name (alt text only) is typed from its bytes', async () => {
  const win = mockFetch(dom(grokReply('<p><img src="https://assets.grok.com/users/u/generated/g2/content" alt="a misty ridge at dawn" width="512"></p>'), { url: 'https://grok.com/chat/c1' }),
    { 'https://assets.grok.com/users/u/generated/g2/content': PNG });
  const r = await A.collectAssets(win, win.document, instr('grok'), 0, {});
  assert.deepEqual(r.assets.map((a) => a.name), ['image.png']);
  assert.equal(r.assets[0].mime, 'image/png');
});

test('links to other sites, to pages, and avatars/icons are not files the AI made', async () => {
  const win = mockFetch(dom(grokReply('<p>See <a href="https://example.com/spec.pdf">the spec</a> and <a href="/how-it-works.html">the page</a><img class="avatar" src="https://assets.grok.com/a.png" width="40"></p>'), { url: 'https://grok.com/chat/c1' }), {});
  const r = await A.collectAssets(win, win.document, instr('grok'), 0, {});
  assert.deepEqual(r.assets, []);
  assert.deepEqual(r.missed, []);
});

test('envelope chip block: found by exact name, by alias, by the path\'s file name, or as the only unclaimed file of that type; declared size and md5 are advisory', () => {
  const asset = (name, aliases) => ({ name, mime: 'image/jpeg', b64: JPG.toString('base64'), aliases: aliases || [] });
  const text = (chip) => 'DWX-FILE-BEGIN path="/assets/img/how-it-works-bg.jpg" type="image/jpeg" bytes="-" md5="-" encoding="chip"\n' + chip + '\nDWX-FILE-END path="/assets/img/how-it-works-bg.jpg"\nDWX-MANIFEST\npath="/assets/img/how-it-works-bg.jpg" type="image/jpeg" bytes="-" md5="-"\nDWX-MANIFEST-END\n';
  for (const [chip, assets] of [
    ['image.jpg', [asset('image.jpg')]],
    ['image.jpg', [asset('other.jpg', ['image.jpg'])]],
    ['wrong-name.jpg', [asset('how-it-works-bg.jpg')]],
    ['wrong-name.jpg', [asset('image.jpg')]]
  ]) {
    const r = E.parseEnvelope(text(chip), assets);
    assert.equal(r.ok, true, chip + ' ' + JSON.stringify(r.issues));
    assert.equal(r.files[0].md5, E.md5hex(JPG));
    assert.equal(r.files[0].bytes, JPG.length);
  }
  // a fabricated md5 on a chip (the AI cannot know it) is not an error
  const fake = text('image.jpg').replace(/md5="-"/g, 'md5="61d78c42ec49691c87caf30497713618"').replace(/bytes="-"/g, 'bytes="123456"');
  assert.equal(E.parseEnvelope(fake, [asset('image.jpg')]).ok, true);
  // ... but the same fake md5 on a text file still fails
  const t = E.formatFile({ path: '/index.html', type: 'text/html', encoding: 'text', text: '<html></html>\n', fence: 'html' }).text.replace(/md5="[0-9a-f]{32}"/, 'md5="61d78c42ec49691c87caf30497713618"');
  assert.equal(E.parseEnvelope(t).ok, false);
  // two different-typed attachments are never guessed between
  const two = E.parseEnvelope(text('nope.jpg'), [asset('a.jpg'), asset('b.jpg')]);
  assert.equal(two.ok, false);
  assert.equal(two.issues[0].code, 'chip_missing');
  assert.match(two.issues[0].detail, /attachments read from the reply: a\.jpg, b\.jpg/);
});

test('shared prompt: one spec for all four providers tells the AI to write a chip block (exact path, bytes="-" md5="-") and attach the file', () => {
  const spec = E.envelopeSpec();
  assert.match(spec, /encoding="chip"/);
  assert.match(spec, /bytes="-"/);
  assert.match(spec, /attach it to your reply/);
  assert.match(spec, /every picture or binary file the page uses/);
  for (const n of ['gemini', 'chatgpt', 'grok', 'claude']) assert.equal(fs.readFileSync(path.join(__dirname, '../extension/instructions/' + n + '.json'), 'utf8').includes('DWX-FILE-BEGIN'), false);
});

// ---- markup.js staging ----
const srvMarkup = path.join(__dirname, '../server/markup/markup.js');   // the public repo carries only the mock copy (kept identical)
const src = fs.readFileSync(fs.existsSync(srvMarkup) ? srvMarkup : path.join(__dirname, '../mock/markup.js'), 'utf8');
const grab = (name) => { const m = new RegExp('function ' + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n  \\}').exec(src); assert.ok(m, name); return m[0]; };
const grabVar = (name) => { const m = new RegExp('var ' + name + ' = [^\\n]*;').exec(src); assert.ok(m, name); return m[0]; };
const envBlock = (src.match(/\/\/ <dwx-envelope-start>[\s\S]*?\/\/ <dwx-envelope-end>/) || [''])[0];
const M = new Function('location', 'XT', 'brand', 'xtStagedGet', 'xtAllRefs', [envBlock, grabVar('XT_LIM'), grabVar('XT_MIME'), grabVar('XT_SAVE_TYPES'), grabVar('XT_BLOCKED'), grabVar('XT_STOP'),
  grab('xtExt'), grab('xtBase'), grab('xtKind'), grab('xtB64Text'), grab('xtProse'), grab('xtResolveAny'), grab('xtProsePaths'), grab('xtEnvelopeOf'), grab('xtTokens'), grab('xtGenUp'), grab('xtGenAssets'), grab('xtPairMissing'),
  'return { xtGenAssets, xtPairMissing, xtProsePaths };'].join('\n'))({ href: 'https://dwalliance.com/how-it-works.html', origin: 'https://dwalliance.com' }, { app: false }, 'B1', () => null,
  (text) => { const out = []; String(text).replace(/(?:src|href)="([^"]+)"|url\(([^)]+)\)/g, (m, a, b) => { const r = a || b; if (r && r.charAt(0) === '/') out.push(r); return m; }); return out; });
const B64 = JPG.toString('base64');

test('staging: the asset is placed by an alias (the name the reply gave it), never at a /workspace/ path', () => {
  const html = '<!doctype html><html><head><style>body{background:url(/assets/img/how-it-works-bg.jpg)}</style></head><body></body></html>';
  const ups = [{ file: { path: '/how-it-works.html', kind: 'html' }, content: html, size: html.length }];
  const d = { text: 'Save the image as assets/img/how-it-works-bg.jpg. Link: /workspace/artifacts/how-it-works-bg.jpg', blocks: [], assets: [{ name: 'image.jpg', b64: B64, aliases: ['how-it-works-bg.jpg'] }] };
  assert.deepEqual(M.xtProsePaths(d), ['/assets/img/how-it-works-bg.jpg']);
  const res = M.xtGenAssets(d, ups, {});
  assert.deepEqual(res.ups.map((u) => u.file.path), ['/assets/img/how-it-works-bg.jpg']);
  assert.equal(res.ups[0].gen, true);
  assert.deepEqual(res.unplaced, []);
});

test('staging: a picture the reply never names fills the one MISSING path of its type, and only a missing one', () => {
  const left = [{ name: 'image.jpg', b64: B64 }];
  const up = M.xtPairMissing(left, ['/assets/img/how-it-works-bg.jpg'], {});
  assert.deepEqual(up.map((u) => u.file.path), ['/assets/img/how-it-works-bg.jpg']);
  assert.equal(up[0].paired, true);
  assert.deepEqual(M.xtPairMissing(left, ['/assets/img/bg.png'], {}), [], 'a .png path is not filled with jpeg bytes');
  assert.deepEqual(M.xtPairMissing(left, ['/a.jpg', '/b.jpg'], {}), [], 'two candidates and no word in common: not guessed');
  assert.deepEqual(M.xtPairMissing(left, ['/assets/img/how-it-works-bg.jpg'], { '/assets/img/how-it-works-bg.jpg': 1 }), [], 'a path the reply already filled is left alone');
  assert.deepEqual(M.xtPairMissing([{ name: 'image.jpg', b64: B64 }, { name: 'image-2.jpg', b64: B64 }], ['/x/hero-sky.jpg'], {}).length, 0, 'two files, one path: not guessed');
});

test('staging: a chip the envelope already placed is not placed a second time by name', () => {
  const html = '<html><body><img src="/assets/img/how-it-works-bg.jpg"></body></html>';
  const ups = [{ file: { path: '/how-it-works.html', kind: 'html' }, content: html, size: html.length }];
  const d = { text: '', assets: [{ name: 'how-it-works-bg.jpg', b64: B64, aliases: [] }], envelope: { found: true, ok: true, files: [{ path: '/assets/img/how-it-works-bg.jpg', ok: true, chipName: 'how-it-works-bg.jpg' }], issues: [] } };
  const res = M.xtGenAssets(d, ups, { '/assets/img/how-it-works-bg.jpg': 1 });
  assert.deepEqual(res.ups, []);
  assert.deepEqual(res.unplaced, []);
});

// ---- per-provider audit: every provider reads chips/links from the latest reply with the same code ----
test('audit: ChatGPT, Claude and Gemini instructions all have a generated-files reader; ChatGPT\'s finds sandbox: links, Claude\'s artifact cards', () => {
  for (const n of ['chatgpt', 'gemini', 'grok', 'claude']) {
    const g = instr(n).steps.files.generated;
    assert.ok(g && g.selectors.length && g.downloadSelectors.length, n);
  }
  const win = dom('<div data-message-author-role="assistant"><div class="markdown"><p>Here you go: <a href="sandbox:/mnt/data/hero.png">hero.png</a></p></div></div>', { url: 'https://chatgpt.com/c/x' });
  const target = win.document.querySelector('[data-message-author-role]');
  const chips = A.findChips(win, target, instr('chatgpt').steps.files.generated);
  assert.deepEqual(chips.map((c) => c.name), ['hero.png']);
  const win2 = dom('<div class="font-claude-response"><div data-testid="file-card"><span>logo.svg</span><a href="blob:https://claude.ai/abc">open</a></div></div>', { url: 'https://claude.ai/chat/x' });
  const chips2 = A.findChips(win2, win2.document.querySelector('.font-claude-response'), instr('claude').steps.files.generated);
  assert.deepEqual(chips2.map((c) => c.name), ['logo.svg']);
});

test('audit: a sandbox: chip is only clicked through the hook capture, and the guard still blocks forbidden controls', async () => {
  const win = dom('<div data-message-author-role="assistant"><div class="markdown"><p><a href="sandbox:/mnt/data/hero.png">hero.png</a></p></div></div>', { url: 'https://chatgpt.com/c/x' });
  const clicks = [];
  win.document.querySelector('a').addEventListener('click', (e) => { e.preventDefault(); clicks.push('a'); });
  // no hook alive and none can be injected: nothing is clicked, the name is reported
  const r = await A.collectAssets(win, win.document, instr('chatgpt'), 0, {});
  assert.deepEqual(r.assets, []);
  assert.deepEqual(r.missed.map((m) => m.name), ['hero.png']);
  assert.deepEqual(clicks, [], 'read-only without the capture hook');
});

test('recover/rescan: the chip fields survive the content-script sanitiser and the service worker hand-off', () => {
  const dw = fs.readFileSync(path.join(__dirname, '../extension/content/dw.js'), 'utf8');
  assert.match(dw, /aliases: al/);
  assert.match(dw, /o\.chipName/);
  assert.match(dw, /seen: \(Array\.isArray\(m\.seen\)/);
  const sw = fs.readFileSync(path.join(__dirname, '../extension/background/sw.js'), 'utf8');
  assert.match(sw, /via: 'rescan' \}/);
  assert.match(sw, /assets: recov\.assets, assetsMissed: recov\.assetsMissed, envelope: recov\.envelope, provider: job\.siteId, via: 'rescan'/);
});

test('stale page script: the loader versions the markup.js URL by ETag; the extension refetches and reloads once when the page is older than 0.1.18', () => {
  const loaderPath = path.join(__dirname, '../server/prod/dw_edit.v018.js');
  if (fs.existsSync(loaderPath)) {
    const loader = fs.readFileSync(loaderPath, 'utf8');
    assert.match(loader, /method: 'HEAD'/);
    assert.match(loader, /'\/markup\/markup\.js' \+ \(v \? '\?v=' \+ encodeURIComponent\(v\) : ''\)/);
  }
  const dw = fs.readFileSync(path.join(__dirname, '../extension/content/dw.js'), 'utf8');
  assert.match(dw, /MIN_MARKUP = '0\.1\.18'/);
  assert.match(dw, /cache: 'reload'/);
  assert.match(dw, /sessionStorage\.getItem\(key\)/);
  assert.match(src, /mv: '0\.1\.18'/);
});

// ---- recover / rescan: the real gpt:peek handler (what Recover reply and the no_stream rescan call) on the Grok mock ----
test('recover: gpt:peek on a Grok chat with the page in the envelope and a generated image.jpg returns the chip, its alias and a valid envelope', async () => {
  const { JSDOM } = require('jsdom');
  const root = path.join(__dirname, '..');
  const html = fs.readFileSync(root + '/mock/grok.html', 'utf8').replace('<script src="/aimock.js"></script>', '<script>' + fs.readFileSync(root + '/mock/aimock.js', 'utf8') + '</script>');
  const d = new JSDOM(html, { url: 'https://grok.com/?speed=1&tokens=2&reply=chipblock', runScripts: 'dangerously', pretendToBeVisual: true });
  const win = d.window;
  const ta = win.document.querySelector('textarea'); ta.value = 'hi'; ta.dispatchEvent(new win.Event('input', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 300));
  win.document.querySelector("button[data-testid='chat-submit']").click();
  await new Promise((r) => setTimeout(r, 1500));
  let listener = null;
  win.chrome = { runtime: { id: 'x', sendMessage: () => Promise.resolve(null), onMessage: { addListener: (fn) => { listener = fn; } } } };
  win.fetch = async () => ({ ok: false, status: 404 });
  win.DWX = Object.assign({}, require('../extension/lib/interpreter.js'), require('../extension/lib/assets.js'), require('../extension/lib/envelope.js'));
  win.eval(fs.readFileSync(root + '/extension/content/chatgpt.js', 'utf8'));
  assert.ok(listener, 'content script registered');
  const reply = await new Promise((resolve) => {
    const ret = listener({ type: 'gpt:peek', instr: instr('grok') }, { id: 'x' }, resolve);
    assert.equal(ret, true, 'async peek');
  });
  assert.equal(reply.ok, true);
  assert.deepEqual(reply.assets.map((a) => a.name), ['image.jpg']);
  assert.deepEqual(reply.assets[0].aliases, ['how-it-works-bg.jpg']);
  assert.equal(reply.envelope.found, true);
  assert.equal(reply.envelope.ok, true, JSON.stringify(reply.envelope.issues));
  assert.deepEqual(reply.envelope.files.map((f) => [f.path, f.ok, f.chipName || '']), [['/editor.html', true, ''], ['/assets/img/how-it-works-bg.jpg', true, 'image.jpg']]);
});

test('a rendered code block that leaves its header label above the fence still unwraps, and a file that merely contains a fence is untouched', () => {
  assert.equal(E.unwrapFence('\nhtml\n\n```html\n<p>a</p>\n```\nCopy'), '<p>a</p>');
  assert.equal(E.unwrapFence('```md\n# t\n```js\nx\n```\n```'), '# t\n```js\nx\n```');
  assert.equal(E.unwrapFence('Here is the file, please check it carefully before you publish it.\n```\nX\n```'), 'Here is the file, please check it carefully before you publish it.\n```\nX\n```');
});
