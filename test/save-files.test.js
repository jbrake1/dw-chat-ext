// v0.1.4: the AI's updated files go back to /files as a staged preview (staging:true), then publish_staging / discard_staging. (1) the extension reads each reply code block with the
// text just above it; (2) markup.js (the DW editor) matches each block to a file that was SENT with this request.
const test = require('node:test'), assert = require('node:assert');
const fs = require('fs'), path = require('path');
const I = require('../extension/lib/interpreter.js');
const { dom, bundled } = require('./helpers.js');

test('readBlocks: code of every <pre> in the newest reply, with the "File:" text above it, no Copy-code header', () => {
  const w = dom('<div data-message-author-role="assistant"><div class="markdown"><p>old</p></div></div>' +
    '<div data-message-author-role="assistant"><div class="markdown"><p>Here you go.</p><p>File: <code>/index.html</code></p>' +
    '<pre><div>html</div><button>Copy code</button><code class="language-html">&lt;html&gt;&lt;body&gt;&lt;h1&gt;New&lt;/h1&gt;&lt;/body&gt;&lt;/html&gt;\n</code></pre>' +
    '<p>File: /css/site.css</p><pre><div>css</div><code class="language-css">h1{color:red}\n</code></pre><p>Done.</p></div></div>');
  const instr = bundled('chatgpt');
  const b = I.readBlocks(w, w.document, instr, 1);
  assert.equal(b.length, 2);
  assert.equal(b[0].lang, 'html'); assert.match(b[0].label, /File: \/index\.html$/); assert.equal(b[0].code, '<html><body><h1>New</h1></body></html>\n');
  assert.equal(b[1].lang, 'css'); assert.equal(b[1].label, 'File: /css/site.css'); assert.equal(b[1].code, 'h1{color:red}\n');
  assert.deepEqual(I.readBlocks(w, w.document, instr, 2), []);   // no new message yet
});

// markup.js functions, taken from the served file itself
const src = fs.readFileSync(path.join(__dirname, '../server/markup/markup.js'), 'utf8');
const grab = (name) => { const m = new RegExp('function ' + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n  \\}').exec(src); assert.ok(m, name); return m[0]; };
const grabVar = (name) => { const m = new RegExp('var ' + name + ' = [^\\n]*;').exec(src); assert.ok(m, name); return m[0]; };
const envBlock = (src.match(/\/\/ <dwx-envelope-start>[\s\S]*?\/\/ <dwx-envelope-end>/) || [''])[0];
assert.ok(envBlock, 'markup.js is missing the shared envelope parser block');
const M = new Function('location', 'XT', 'brand', [envBlock, grabVar('XT_LIM'), grabVar('XT_MIME'), grabVar('XT_SAVE_TYPES'), grabVar('XT_LANG'),
  grab('xtExt'), grab('xtBase'), grab('xtHtmlFrom'), grab('xtKind'), grab('xtB64Text'), grab('xtEnvelopeOf'), grab('xtEnvelopeDest'), grab('xtMatchBlock'), grab('xtUpdatesFrom'), grab('xtCap'), grab('xtTargetOf'),
  'return { xtMatchBlock, xtUpdatesFrom, xtTargetOf, xtEnvelopeOf, xtParseEnvelope: typeof xtParseEnvelope==="function"?xtParseEnvelope:undefined };'].join('\n'))({ href: 'https://example.com/' }, { app: false }, 'B1');
const MA = new Function('location', 'XT', 'brand', [grab('xtTargetOf'), 'return { xtTargetOf };'].join('\n'))({ href: 'https://app.example/' }, { app: true }, 'B1');
const PAGE = '<!doctype html>\n<html><head><link rel="stylesheet" href="/css/site.css"></head><body><h1>Old</h1></body></html>\n';
const SENT = [
  { path: '/index.html', name: 'index.html', base: 'index.html', kind: 'html', page: true, text: PAGE },
  { path: '/css/site.css', name: 'site.css', base: 'site.css', kind: 'css', page: false, text: 'h1{color:black}\n' },
  { path: '/js/menu.js', name: 'menu.js', base: 'menu.js', kind: 'js', page: false, text: 'var a=1;\n' },
  { path: '/img/logo.png', name: 'logo.png', base: 'logo.png', kind: 'img', page: false, text: null }
];
const NEWPAGE = PAGE.replace('Old', 'New');

test('blocks are matched to sent files by path, then name, then a single file of that language', () => {
  const u = M.xtUpdatesFrom({ blocks: [
    { label: 'File: /index.html', lang: 'html', code: NEWPAGE },
    { label: 'Updated `site.css`:', lang: 'css', code: 'h1{color:red}\n' },
    { label: 'and the script', lang: 'javascript', code: 'var a=2;\n' }
  ] }, SENT);
  assert.deepEqual(u.map((x) => x.file.path), ['/index.html', '/css/site.css', '/js/menu.js']);
  assert.equal(u[0].content, NEWPAGE);
  const v = M.xtUpdatesFrom({ blocks: [{ label: 'File: /index.html (it links /css/site.css)', lang: '', code: NEWPAGE }] }, SENT);
  assert.deepEqual(v.map((x) => x.file.path), ['/index.html']);
});
test('only files that were sent: an unknown path, an unchanged file, a fragment or an over-size file are dropped', () => {
  const u = M.xtUpdatesFrom({ blocks: [
    { label: 'File: /admin/secret.php', lang: 'php', code: '<?php echo 1;' },
    { label: 'File: /other/new.css', lang: '', code: 'body{}' },
    { label: 'File: /js/menu.js', lang: 'js', code: 'var a=1;\n\n' },          // unchanged (trailing space only)
    { label: 'File: /index.html', lang: 'html', code: '<h1>New</h1>' },        // a fragment never replaces a page
    { label: 'File: /css/site.css', lang: 'css', code: 'x'.repeat(10 * 1024 * 1024 + 1) }
  ] }, SENT);
  assert.deepEqual(u, []);
});
test('the last block for a path wins; images only as a same-type data URL', () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const u = M.xtUpdatesFrom({ blocks: [
    { label: 'File: /css/site.css', lang: 'css', code: 'h1{color:red}\n' },
    { label: 'File: /css/site.css (fixed)', lang: 'css', code: 'h1{color:blue}\n' },
    { label: 'File: /img/logo.png', lang: '', code: 'data:image/jpeg;base64,' + png },
    { label: 'File: /img/logo.png', lang: '', code: 'data:image/png;base64,' + png }
  ] }, SENT);
  assert.deepEqual(u.map((x) => x.file.path), ['/css/site.css', '/img/logo.png']);
  assert.equal(u[0].content, 'h1{color:blue}\n');
  assert.deepEqual(u[1].content, { b64: png });
});
test('an older extension (no blocks): the page HTML is taken from the reply text', () => {
  const u = M.xtUpdatesFrom({ text: 'Sure.\nhtml\nCopy code\n' + NEWPAGE + '\nDone.' }, SENT);
  assert.equal(u.length, 1); assert.equal(u[0].file.path, '/index.html'); assert.match(u[0].content, /<h1>New<\/h1>/);
});
test('staging target: file_name and folder from the sent path; the /<brand>/ prefix is dropped on the app host only', () => {
  assert.deepEqual(M.xtTargetOf('/index.html'), { file_name: 'index.html', file_path: '' });
  assert.deepEqual(M.xtTargetOf('/css/site%20v2.css'), { file_name: 'site v2.css', file_path: 'css' });
  assert.deepEqual(M.xtTargetOf('/B1/css/site.css'), { file_name: 'site.css', file_path: 'B1/css' });
  assert.deepEqual(MA.xtTargetOf('/B1/css/site.css'), { file_name: 'site.css', file_path: 'css' });
  assert.deepEqual(MA.xtTargetOf('/B1/index.html'), { file_name: 'index.html', file_path: '' });
});
test('markup.js stages through /markup/?a=files only (create staging:true, publish_staging, discard_staging) with CSRF', () => {
  assert.match(src, /fetch\(q\('\?a=files'\)/);
  assert.match(src, /'X-DW-Markup': '1', 'X-DW-CSRF': csrf, 'Content-Type': 'application\/json'/);
  assert.match(src, /action: 'create', staging: true, file_name: t\.file_name, file_path: t\.file_path/);
  assert.match(src, /action: 'publish_staging', id: it\.id/);
  assert.match(src, /action: 'discard_staging', id: it\.id/);
  assert.doesNotMatch(src, /_dw\/ext\/files|_dw\/ext\/pass|action: 'delete'|action: 'update'|action: 'draft'|action: 'publish',|action: 'restore'/);
  assert.match(src, /Preview expires in ' \+ xtLeft\(left\)/);
  assert.match(src, /var XT_TTL = 10 \* 60 \* 1000;/);
  assert.match(src, /window\.confirm\('Publish /);
});
test('a file named in passing of another type does not capture a block (a whole HTML page goes to the page)', () => {
  const u = M.xtUpdatesFrom({ blocks: [{ label: 'Also 3 more files: index.html, site.css, logo.png. result.html notes.txt docs', lang: '', code: NEWPAGE }] }, SENT);
  assert.deepEqual(u.map((x) => x.file.path), ['/index.html']);
  const v = M.xtUpdatesFrom({ blocks: [{ label: 'see logo.png and then File: /css/site.css', lang: 'css', code: 'h1{color:green}\n' }] }, SENT);
  assert.deepEqual(v.map((x) => x.file.path), ['/css/site.css']);
});
