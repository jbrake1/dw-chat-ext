#!/usr/bin/env node
/* Copies the factory body of extension/lib/envelope.js into server/markup/markup.js (and mock/markup.js) between the
 * <dwx-envelope-start>/<dwx-envelope-end> markers, so the editor page and the extension share ONE parser source.
 * Usage: node scripts/sync-envelope.js   (run after any change to envelope.js) */
const fs = require('fs'), path = require('path');
const root = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(root, 'extension/lib/envelope.js'), 'utf8');
const m = src.match(/function \(\) \{\n([\s\S]*)\n\}\);\s*$/);
if (!m) throw new Error('envelope.js factory body not found');
const body = m[1];
const block = "  // <dwx-envelope-start>\n  var xtEnv = (function () {\n" + body + "\n  })();\n" +
  "  function xtParseEnvelope(text, assets) { return xtEnv.parseEnvelope(text, assets); }\n" +
  "  function xtEnvelopeSpec() { return xtEnv.envelopeSpec(); }\n" +
  "  function xtResendPrompt(issues) { return xtEnv.resendPrompt(issues); }\n" +
  "  // <dwx-envelope-end>";
for (const f of ['server/markup/markup.js', 'mock/markup.js']) {
  const p = path.join(root, f);
  if (!fs.existsSync(p)) continue;   // the public repo has only mock/markup.js
  let t = fs.readFileSync(p, 'utf8');
  const a = t.indexOf('  // <dwx-envelope-start>'), b = t.indexOf('  // <dwx-envelope-end>');
  if (a < 0 || b < 0) throw new Error('markers missing in ' + f);
  t = t.slice(0, a) + block + t.slice(b + '  // <dwx-envelope-end>'.length);
  fs.writeFileSync(p, t);
}
console.log('synced envelope into markup.js and mock/markup.js');
