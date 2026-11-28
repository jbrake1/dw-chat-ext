/* DW Chat Integration: strict file envelope (v0.1.17).
 * Suggest an edit asks the AI to return every file in a fixed, machine-parseable block
 * (DWX-FILE-BEGIN / DWX-FILE-END plus a DWX-MANIFEST). Markers are plain ASCII lines so they
 * survive Markdown rendering and copy (HTML comments vanish from textContent; heading prefixes
 * can be eaten by Markdown). This parses the reconstructed reply text first, validates length
 * and md5, and checks the manifest against the blocks. encoding=chip matches a download chip
 * by file name (v0.1.18: also by an alias name or, for the only unclaimed file of that type, by path); a chip's
 * bytes and md5 come from the file itself, so what the AI declares for them is advisory. */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.DWX = root.DWX || {}; Object.assign(root.DWX, api); }
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  var BEGIN = 'DWX-FILE-BEGIN';
  var END = 'DWX-FILE-END';
  var MAN_BEGIN = 'DWX-MANIFEST';
  var MAN_END = 'DWX-MANIFEST-END';
  var ENCODINGS = { text: 1, base64: 1, chip: 1 };
  var PATH_RE = /^(?:\/)?(?:[A-Za-z0-9._~%-]+\/)*[A-Za-z0-9._~%-]+\.[A-Za-z0-9]{1,5}$/;
  var MD5_RE = /^[0-9a-f]{32}$/;
  var MAX_FILES = 20;
  var MAX_FILE = 10 * 1024 * 1024;
  var MAX_TOTAL = 30 * 1024 * 1024;

  function utf8Bytes(s) {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(String(s == null ? '' : s));
    var str = String(s == null ? '' : s), out = [], i = 0;
    for (; i < str.length; i++) {
      var c = str.charCodeAt(i);
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
      else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
        var c2 = str.charCodeAt(++i);
        var u = 0x10000 + ((c & 0x3ff) << 10) + (c2 & 0x3ff);
        out.push(0xf0 | (u >> 18), 0x80 | ((u >> 12) & 63), 0x80 | ((u >> 6) & 63), 0x80 | (u & 63));
      } else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return new Uint8Array(out);
  }

  // Compact MD5 of a Uint8Array or string; lowercase hex. Used to fill and check the md5 attribute.
  function md5hex(input) {
    var bytes = typeof input === 'string' ? utf8Bytes(input) : (input || new Uint8Array(0));
    function rl(x, c) { return (x << c) | (x >>> (32 - c)); }
    function add(a, b) { var l = (a & 0xffff) + (b & 0xffff), h = (a >> 16) + (b >> 16) + (l >> 16); return (h << 16) | (l & 0xffff); }
    var K = [], i;
    for (i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) | 0;
    var S = [7,12,17,22,7,12,17,22,7,12,17,22,7,12,17,22,5,9,14,20,5,9,14,20,5,9,14,20,5,9,14,20,4,11,16,23,4,11,16,23,4,11,16,23,4,11,16,23,6,10,15,21,6,10,15,21,6,10,15,21,6,10,15,21];
    var n = bytes.length, bit = n * 8;
    var len = (((n + 8) >> 6) + 1) * 16;
    var w = new Array(len); for (i = 0; i < len; i++) w[i] = 0;
    for (i = 0; i < n; i++) w[i >> 2] |= bytes[i] << ((i % 4) * 8);
    w[n >> 2] |= 0x80 << ((n % 4) * 8);
    w[len - 2] = bit & 0xffffffff; w[len - 1] = (bit / 0x100000000) | 0;
    var a0 = 1732584193, b0 = -271733879, c0 = -1732584194, d0 = 271733878;
    for (i = 0; i < len; i += 16) {
      var A = a0, B = b0, C = c0, D = d0, j, f, g, tmp;
      for (j = 0; j < 64; j++) {
        if (j < 16) { f = (B & C) | ((~B) & D); g = j; }
        else if (j < 32) { f = (D & B) | ((~D) & C); g = (5 * j + 1) % 16; }
        else if (j < 48) { f = B ^ C ^ D; g = (3 * j + 5) % 16; }
        else { f = C ^ (B | (~D)); g = (7 * j) % 16; }
        tmp = D; D = C; C = B;
        B = add(B, rl(add(add(A, f), add(K[j], w[i + g] || 0)), S[j]));
        A = tmp;
      }
      a0 = add(a0, A); b0 = add(b0, B); c0 = add(c0, C); d0 = add(d0, D);
    }
    function hex(n) {
      var s = '', k;
      for (k = 0; k < 4; k++) s += ('0' + ((n >> (k * 8)) & 0xff).toString(16)).slice(-2);
      return s;
    }
    return hex(a0) + hex(b0) + hex(c0) + hex(d0);
  }

  function normPath(p) {
    p = String(p || '').trim();
    if (!p || /\.\.|\\/.test(p)) return '';
    p = p.replace(/\/{2,}/g, '/');
    return PATH_RE.test(p) ? p : '';
  }

  function parseAttrs(s) {
    var out = {}, re = /([A-Za-z][A-Za-z0-9_-]*)\s*=\s*"([^"]*)"/g, m;
    s = String(s || '');
    while ((m = re.exec(s))) out[m[1].toLowerCase()] = m[2];
    return out;
  }

  function unwrapFence(text) {
    var s = String(text == null ? '' : text).replace(/^\uFEFF/, '');
    var trimmed = s.replace(/^\s+/, '').replace(/\s+$/, '');
    var m = /^```[^\n]*\n([\s\S]*?)\n?```$/.exec(trimmed);
    if (m) return m[1];
    // v0.1.18: a rendered code block can leave its header text (the language, "Copy code") around the fence in the reply
    // text, so the fence is not the first thing in the body. Take the one fenced block when only short header words
    // surround it (not a file that merely contains a fence).
    var h = /^([^`\n]{0,40}(?:\n[^`\n]{0,40}){0,2})\n```[^\n]*\n([\s\S]*?)\n?```[ \t]*((?:\n?[^`\n]{0,40}){0,2})$/.exec(trimmed);
    if (h && /^[\sA-Za-z0-9+#._:-]*$/.test(h[1]) && /^[\sA-Za-z0-9+#._:-]*$/.test(h[3])) return h[2];
    return s;
  }

  // Markdown fences often add or drop a trailing newline. Prefer the candidate that
  // matches the declared md5, then the declared byte length, then the unwrapped body.
  function pickText(raw, bytesAttr, md5Attr) {
    var inner = unwrapFence(raw);
    var cands = [inner];
    function add(x) { if (cands.indexOf(x) < 0) cands.push(x); }
    if (inner.slice(-1) === '\n') add(inner.slice(0, -1));
    else add(inner + '\n');
    add(inner.replace(/^\s+/, '').replace(/\s+$/, ''));
    add(inner.replace(/^\s+/, '').replace(/\s+$/, '') + '\n');
    var i, c, b;
    if (md5Attr) {
      for (i = 0; i < cands.length; i++) { c = cands[i]; if (md5hex(utf8Bytes(c)) === md5Attr) return c; }
    }
    if (bytesAttr != null) {
      for (i = 0; i < cands.length; i++) { c = cands[i]; b = utf8Bytes(c); if (b.length === bytesAttr) return c; }
    }
    return inner;
  }

  function b64Decode(s) {
    s = String(s || '').replace(/\s+/g, '');
    if (!s || /[^A-Za-z0-9+/=]/.test(s)) return null;
    try {
      if (typeof atob === 'function') {
        var bin = atob(s), u = new Uint8Array(bin.length), i;
        for (i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
        return u;
      }
      if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(s, 'base64'));
    } catch (e) { return null; }
    return null;
  }

  function b64Encode(bytes) {
    if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
    var s = '', i;
    for (i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s);
  }

  function chipNames(a) {
    var out = [];
    if (a && a.name) out.push(String(a.name));
    if (a && Array.isArray(a.aliases)) a.aliases.forEach(function (x) { if (x) out.push(String(x)); });
    return out;
  }
  function baseOf(p) { return String(p || '').split('?')[0].split('#')[0].split('/').pop().split('\\').pop(); }
  function extOfName(n) { var m = /\.([A-Za-z0-9]{1,5})$/.exec(String(n || '')); var e = m ? m[1].toLowerCase() : ''; return e === 'jpeg' ? 'jpg' : e; }
  // v0.1.18: a chip is found by the exact name on the line, then by any name the chip is also known by (a generated picture
  // is often shown as image.jpg while the reply links the name it wants), then by the base name of the file's path, and
  // last as the only still-unclaimed attachment of the file's type. `used` holds the names already given to another file.
  function findChip(assets, name, path, used) {
    var want = String(name || '').trim(), i, a, n, hit = null, lw = want.toLowerCase();
    used = used || {};
    if (!Array.isArray(assets)) return null;
    function free(x) { return x && !used[x.name]; }
    function pass(match) {
      for (var i2 = 0; i2 < assets.length; i2++) {
        var x = assets[i2];
        if (!x || typeof x.b64 !== 'string') continue;
        if (chipNames(x).some(match)) return x;
      }
      return null;
    }
    if (want) {
      hit = pass(function (n2) { return n2 === want; }) || pass(function (n2) { return n2.toLowerCase() === lw; });
      if (hit) return hit;
    }
    var pb = baseOf(path).toLowerCase();
    if (pb) {
      hit = pass(function (n2) { return n2.toLowerCase() === pb; });
      if (hit) return hit;
    }
    var pe = extOfName(path || want);
    if (pe) {
      var same = assets.filter(function (x) { return x && typeof x.b64 === 'string' && free(x) && extOfName(x.name) === pe; });
      if (same.length === 1) return same[0];
    }
    return null;
  }

  function issue(list, code, path, detail) {
    var it = { code: code };
    if (path) it.path = path;
    if (detail) it.detail = String(detail).slice(0, 200);
    list.push(it);
    return it;
  }

  function fileFromAttrs(attrs) {
    var path = normPath(attrs.path);
    var encoding = String(attrs.encoding || 'text').toLowerCase();
    var type = String(attrs.type || '').slice(0, 80);
    var bytes = attrs.bytes != null && attrs.bytes !== '' ? Number(attrs.bytes) : null;
    var md5 = String(attrs.md5 || '').toLowerCase();
    return {
      path: path,
      type: type,
      encoding: encoding,
      bytesAttr: (bytes != null && isFinite(bytes) && bytes >= 0) ? bytes : null,
      md5Attr: MD5_RE.test(md5) ? md5 : (md5 ? md5 : '')
    };
  }

  function resolveContent(file, raw, assets, issues, used) {
    used = used || {};
    var enc = file.encoding;
    if (!ENCODINGS[enc]) { issue(issues, 'unknown_encoding', file.path, enc); file.ok = false; return; }
    if (enc === 'chip') {
      var name = String(raw || '').trim().split(/\s+/)[0].replace(/^[`'"*\[(]+|[`'"*\])]+$/g, '');
      file.chip = name;
      var chip = findChip(assets, name, file.path, used);
      if (!chip) {
        var have = (Array.isArray(assets) ? assets : []).map(function (x) { return x && x.name; }).filter(Boolean).slice(0, 6).join(', ');
        issue(issues, 'chip_missing', file.path, (name || '(empty)') + (have ? ' (attachments read from the reply: ' + have + ')' : ' (no attachment could be read from the reply)'));
        file.ok = false; return;
      }
      used[chip.name] = 1;
      var decoded = b64Decode(chip.b64);
      if (!decoded) { issue(issues, 'invalid_base64', file.path, name); file.ok = false; return; }
      file.bytes = decoded.length;
      file.md5 = md5hex(decoded);
      file.b64 = chip.b64.replace(/\s+/g, '');
      file.type = file.type || chip.mime || '';
      file.chipName = chip.name;
      return;
    }
    if (enc === 'base64') {
      var body = String(raw || '').replace(/\s+/g, '');
      var u = b64Decode(body);
      if (!u) { issue(issues, 'invalid_base64', file.path); file.ok = false; return; }
      file.bytes = u.length;
      file.md5 = md5hex(u);
      file.b64 = body;
      return;
    }
    var text = pickText(raw, file.bytesAttr, file.md5Attr || '');
    var ub = utf8Bytes(text);
    file.text = text;
    file.bytes = ub.length;
    file.md5 = md5hex(ub);
  }

  function checkSums(file, issues) {
    if (file.encoding === 'chip') { if (file.bytes > MAX_FILE) { issue(issues, 'too_large', file.path); file.ok = false; } return; }   // v0.1.18: the editor measured the file itself
    if (file.bytesAttr != null && file.bytes != null && file.bytesAttr !== file.bytes) {
      issue(issues, 'length_mismatch', file.path, 'declared ' + file.bytesAttr + ', actual ' + file.bytes);
      file.ok = false;
    }
    if (file.md5Attr && file.md5 && file.md5Attr !== file.md5) {
      issue(issues, 'md5_mismatch', file.path, 'declared ' + file.md5Attr + ', actual ' + file.md5);
      file.ok = false;
    }
    if (file.bytesAttr == null) issue(issues, 'missing_attr', file.path, 'bytes');
    if (!file.md5Attr) issue(issues, 'missing_attr', file.path, 'md5');
    if (file.bytes > MAX_FILE) { issue(issues, 'too_large', file.path); file.ok = false; }
  }

  function parseManifest(block, issues) {
    var lines = String(block || '').split(/\r?\n/), out = [], i, t, row, p;
    for (i = 0; i < lines.length; i++) {
      t = lines[i].trim();
      if (!t) continue;
      row = fileFromAttrs(parseAttrs(t));
      p = row.path;
      if (!p) { issue(issues, 'invalid_path', '', t.slice(0, 80)); continue; }
      out.push({ path: p, type: row.type, bytes: row.bytesAttr, md5: row.md5Attr });
    }
    return out;
  }

  function indexOfLine(lines, token, from) {
    var i;
    for (i = from || 0; i < lines.length; i++) {
      if (lines[i].trim().indexOf(token) === 0) return i;
    }
    return -1;
  }

  // Primary parser. `text` is the reconstructed reply (markdown). `assets` is the chip list
  // [{name, mime, b64, size}]. Returns {found, ok, files, issues, manifest}.
  function parseEnvelope(text, assets) {
    var issues = [];
    var raw = String(text == null ? '' : text);
    var found = raw.indexOf(BEGIN) >= 0 || raw.indexOf(MAN_BEGIN) >= 0;
    var files = [];
    var manifest = [];
    var result = { found: found, ok: false, files: files, issues: issues, manifest: manifest };
    if (!found) return result;

    var lines = raw.replace(/\r\n/g, '\n').split('\n');
    var i = 0, total = 0, used = {}, usedChips = {};
    while (i < lines.length && files.length < MAX_FILES) {
      var t = lines[i].trim();
      if (t.indexOf(BEGIN) === 0) {
        var attrs = parseAttrs(t.slice(BEGIN.length));
        var file = fileFromAttrs(attrs);
        file.ok = true;
        if (!file.path) { issue(issues, 'invalid_path', attrs.path || '', t.slice(0, 120)); file.ok = false; }
        var endAt = -1, j;
        for (j = i + 1; j < lines.length; j++) {
          if (lines[j].trim().indexOf(END) === 0) { endAt = j; break; }
          if (lines[j].trim().indexOf(BEGIN) === 0) break;
        }
        if (endAt < 0) {
          issue(issues, 'truncated', file.path || attrs.path || '', 'missing ' + END);
          file.ok = false;
          i += 1;
          files.push(file);
          continue;
        }
        var endAttrs = parseAttrs(lines[endAt].trim().slice(END.length));
        var endPath = normPath(endAttrs.path);
        if (file.path && endPath && endPath !== file.path) {
          issue(issues, 'path_mismatch', file.path, 'END path ' + endPath);
          file.ok = false;
        }
        var rawBody = lines.slice(i + 1, endAt).join('\n');
        resolveContent(file, rawBody, assets, issues, usedChips);
        if (file.ok && file.bytes != null) {
          if (total + file.bytes > MAX_TOTAL) { issue(issues, 'too_large', file.path, 'total'); file.ok = false; }
          else total += file.bytes;
        }
        if (file.ok) checkSums(file, issues);
        if (file.path && used[file.path] && file.ok) {
          // later block for the same path replaces the earlier one; mark earlier not ok
          files.forEach(function (prev) { if (prev.path === file.path && prev !== file) prev.ok = false; });
        }
        if (file.path) used[file.path] = 1;
        files.push(file);
        i = endAt + 1;
        continue;
      }
      i += 1;
    }

    var manAt = indexOfLine(lines, MAN_BEGIN, 0);
    if (manAt < 0) issue(issues, 'manifest_missing', '');
    else {
      var manEnd = indexOfLine(lines, MAN_END, manAt + 1);
      if (manEnd < 0) issue(issues, 'manifest_truncated', '');
      else {
        manifest = parseManifest(lines.slice(manAt + 1, manEnd).join('\n'), issues);
        result.manifest = manifest;
        var inMan = {}, inFiles = {};
        manifest.forEach(function (m) { inMan[m.path] = m; });
        files.forEach(function (f) { if (f.path) inFiles[f.path] = f; });
        manifest.forEach(function (m) {
          var f = inFiles[m.path];
          if (!f) { issue(issues, 'manifest_mismatch', m.path, 'listed in the manifest but no file block'); return; }
          if (f.encoding === 'chip') return;                                     // v0.1.18: a chip's size and md5 are measured, not declared
          if (m.bytes != null && f.bytes != null && m.bytes !== f.bytes) issue(issues, 'manifest_mismatch', m.path, 'bytes');
          if (m.md5 && f.md5 && m.md5 !== f.md5) issue(issues, 'manifest_mismatch', m.path, 'md5');
          if (m.type && f.type && m.type !== f.type) issue(issues, 'manifest_mismatch', m.path, 'type');
        });
        files.forEach(function (f) {
          if (f.path && f.ok && !inMan[f.path]) issue(issues, 'manifest_mismatch', f.path, 'file block not listed in the manifest');
        });
      }
    }

    var stagedOk = files.some(function (f) { return f.ok && f.path && (f.text != null || f.b64); });
    result.ok = found && files.length > 0 && files.every(function (f) { return f.ok; }) && issues.length === 0;
    if (!files.length && found) issue(issues, 'empty', '');
    result.stagedOk = stagedOk;
    return result;
  }

  function formatFile(opts) {
    var path = opts.path, type = opts.type || 'text/plain', enc = opts.encoding || 'text';
    var bytes, hash, body;
    if (enc === 'base64') {
      var raw = opts.bytes || (opts.b64 ? b64Decode(opts.b64) : utf8Bytes(opts.text || ''));
      if (!(raw instanceof Uint8Array)) raw = utf8Bytes(String(raw || ''));
      bytes = raw.length; hash = md5hex(raw); body = opts.b64 || b64Encode(raw);
    } else if (enc === 'chip') {
      var chipName = opts.chip || opts.name;
      var chipBytes = opts.bytes || utf8Bytes('');
      if (opts.b64) { var d = b64Decode(opts.b64); if (d) chipBytes = d; }
      bytes = chipBytes.length; hash = md5hex(chipBytes); body = chipName;
    } else {
      var text = opts.text == null ? '' : String(opts.text);
      var ub = utf8Bytes(text);
      bytes = ub.length; hash = md5hex(ub);
      var fence = opts.fence == null ? 'text' : opts.fence;
      if (fence === false) body = text;
      else body = '```' + fence + '\n' + text + (text.slice(-1) === '\n' ? '' : '\n') + '```';
    }
    if (opts.bytesAttr != null) bytes = opts.bytesAttr;
    if (opts.md5Attr) hash = opts.md5Attr;
    var begin = BEGIN + ' path="' + path + '" type="' + type + '" bytes="' + bytes + '" md5="' + hash + '" encoding="' + enc + '"';
    var end = END + ' path="' + path + '"';
    return { text: begin + '\n' + body + '\n' + end + '\n', path: path, type: type, bytes: bytes, md5: hash, encoding: enc };
  }

  function formatManifest(files) {
    var lines = (files || []).map(function (f) {
      return 'path="' + f.path + '" type="' + (f.type || '') + '" bytes="' + f.bytes + '" md5="' + f.md5 + '"';
    });
    return MAN_BEGIN + '\n' + lines.join('\n') + '\n' + MAN_END + '\n';
  }

  function formatEnvelope(files) {
    var blocks = (files || []).map(function (f) { return typeof f.text === 'string' && f.md5 && f.path && f.bytes != null && f.text.indexOf(BEGIN) === 0 ? f : formatFile(f); });
    var body = blocks.map(function (b) { return b.text.replace(/\s+$/, ''); }).join('\n');
    return body + '\n' + formatManifest(blocks.map(function (b) { return { path: b.path, type: b.type, bytes: b.bytes, md5: b.md5 }; }));
  }

  function envelopeSpec() {
    var sample = '<!doctype html>\n<html><body><h1>Hello</h1></body></html>\n';
    var ex = formatFile({ path: '/index.html', type: 'text/html', encoding: 'text', text: sample, fence: 'html' });
    var man = formatManifest([ex]);
    return [
      'Return every file in this exact envelope so the editor can check it. Put each marker on its own line, as plain text (no HTML comments, and do not start the line with #).',
      '',
      'For each file:',
      '',
      BEGIN + ' path="/exact/path" type="mime/type" bytes="N" md5="32-character-lowercase-hex" encoding="text"',
      '',
      'Then the complete file:',
      '- encoding="text": the complete file text. You may wrap it in one markdown code fence; the editor removes that fence.',
      '- encoding="base64": the complete file as raw base64 only (no data: prefix), for pictures, PDFs and other binary files you cannot return as text.',
      '- encoding="chip": for a picture or other binary file you made or edited and cannot paste as text or base64 (an image you generated, for example), attach it to your reply as a downloadable file or image and put one line here with the attachment\'s exact file name (for example how-it-works-bg.jpg). Still write the block, with the exact path where the page will use it. For a chip you cannot know the size or md5, so write bytes="-" and md5="-" (the editor measures the file itself). Do not tell the user to save the file by hand and do not name a path in prose instead of writing the block.',
      '',
      'Then:',
      '',
      END + ' path="/exact/path"',
      '',
      'After every file, list them once, in the same order:',
      '',
      MAN_BEGIN,
      'path="/exact/path" type="mime/type" bytes="N" md5="32-character-lowercase-hex"',
      MAN_END,
      '',
      'bytes is the UTF-8 byte length of the file itself (for base64, the decoded file size). md5 is the MD5 of those same file bytes, as 32 lowercase hex characters. (Only for encoding="chip" use bytes="-" and md5="-".) Use the same file names and paths as the attached sources. Return only files that must change, each as a COMPLETE file (not a diff or a fragment). A download link, chip or image alone is not enough: every file, including every picture or binary file the page uses, needs its own block, and a file you attach needs an encoding="chip" block that names it exactly. HTML pages must be a complete document, starting with <!DOCTYPE html> (or <html>) and ending with </html>.',
      '',
      'Example:',
      '',
      ex.text.replace(/\s+$/, ''),
      man.replace(/\s+$/, '')
    ].join('\n');
  }

  function resendPrompt(issues) {
    var lines = [
      'Please resend every file in the required envelope format. The last reply could not be fully checked.',
      ''
    ];
    (Array.isArray(issues) ? issues : []).slice(0, 20).forEach(function (x) {
      var bit = '- ' + (x.code || 'issue');
      if (x.path) bit += ' (' + x.path + ')';
      if (x.detail) bit += ': ' + x.detail;
      lines.push(bit);
    });
    if (issues && issues.length) lines.push('');
    lines.push(envelopeSpec());
    return lines.join('\n');
  }

  return {
    BEGIN: BEGIN, END: END, MAN_BEGIN: MAN_BEGIN, MAN_END: MAN_END,
    utf8Bytes: utf8Bytes, md5hex: md5hex, normPath: normPath, unwrapFence: unwrapFence,
    parseEnvelope: parseEnvelope, formatFile: formatFile, formatManifest: formatManifest,
    formatEnvelope: formatEnvelope, envelopeSpec: envelopeSpec, resendPrompt: resendPrompt,
    MAX_FILES: MAX_FILES, MAX_FILE: MAX_FILE, MAX_TOTAL: MAX_TOTAL
  };
});
