/* DW Chat Integration: job runner. Runs one request against a chat page by interpreting the site instructions:
 * flow (text / attach / send) -> MutationObserver stream watcher -> done detection -> events.
 * Events go to hooks.emit(evt):
 *   {kind:'step', step, ok, detail}        progress of each interpreter step
 *   {kind:'chunk', seq, text, files}       snapshot of the assistant reply so far (relayed live; held while paused)
 *   {kind:'done', status:'complete'|'stopped', text, files, blocks:[{label, lang, code}], envelope, assets}
 *   {kind:'error', step, code, sent, fatal}
 */
(function (root, factory) {
  var deps = (typeof module === 'object' && module.exports)
    ? { I: Object.assign({}, require('./interpreter.js'), require('./assets.js'), require('./envelope.js')), D: require('./done.js') }
    : { I: root.DWX, D: root.DWX };
  var api = factory(deps.I, deps.D);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.DWX = root.DWX || {}; Object.assign(root.DWX, api); }
})(typeof self !== 'undefined' ? self : globalThis, function (I, D) {
  'use strict';

  function runJob(win, instr, job, hooks) {
    var doc = win.document;
    var emit = hooks.emit || function () {};
    var ac = new win.AbortController();
    var steps = instr.steps;
    var stream = instr.stream;
    var elementMap = new Map();
    var uploads = !!job.file || (Array.isArray(job.files) && job.files.length > 0);       // nothing to blame on a limit when no file was sent
    var pageFileCount = Array.isArray(job.files) ? job.files.length : 0;
    var guard = instr.guard || null;
    var ctl = {
      paused: false, stopRequested: false, finished: false, sent: false, seq: 0,
      observer: null, detector: null, timers: [], lastEmitAt: 0, trailing: null, pendingFinal: null,
      lastSig: null, last: null, baseline: 0, started: false, startedAt: 0, sawStop: false, sawMessage: false, grace: null
    };

    function later(fn, ms) { var t = win.setTimeout(fn, ms); ctl.timers.push(t); return t; }
    function cleanup() {
      ctl.finished = true;
      if (ctl.observer) { ctl.observer.disconnect(); ctl.observer = null; }
      if (ctl.detector) ctl.detector.cancel();
      ctl.timers.forEach(function (t) { win.clearTimeout(t); });
      ctl.timers = [];
      if (ctl.poll != null) { win.clearInterval(ctl.poll); ctl.poll = null; }
      if (ctl.trailing != null) { win.clearTimeout(ctl.trailing); ctl.trailing = null; }
    }
    // v0.1.6: when a step fails for a generic reason, a known notice on the page (usage limit, sign-in wall) explains it better.
    var GENERIC = { selector_not_found: 1, attach_not_confirmed: 1, attach_failed: 1, send_not_found: 1, no_stream: 1, no_reply: 1, done_timeout: 1, text_not_accepted: 1, timeout: 1 };
    function fail(step, code, extra, trace) {
      if (ctl.finished) return;
      if (GENERIC[code]) { try { var nc = I.readNotice(doc, instr); if (nc) code = nc; } catch (e) {} }
      var wasSent = ctl.sent;
      var partial = ctl.last;
      // A ChatGPT upload-limit notice looks like "no reply" (or a failed upload): say what really happened, once.
      if (!extra && uploads && code !== 'aborted' && code !== 'not_logged_in' && (step === 'stream' || step === 'attach' || step === 'send')) {
        var lim = null; try { lim = I.detectLimit(win, doc, partial && partial.newMessage ? partial.text : '', instr, job.prompt); } catch (e) { lim = null; }
        if (lim) { code = lim.code; extra = lim; }
      }
      cleanup();
      var evt = { kind: 'error', step: step, code: code, sent: wasSent, fatal: true, text: partial ? partial.text : '' };
      if (trace && trace.length) evt.trace = trace.slice(0, 8).map(function (x) { return String(x).slice(0, 60); });
      if (extra && extra.code === 'file_limit') { evt.retryAfter = extra.retryAfter || ''; evt.retryDay = extra.retryDay || ''; evt.pageFiles = pageFileCount; }
      emit(evt);
      result.resolve({ ok: false, step: step, code: code });
    }

    var result = {};
    result.promise = new Promise(function (res) { result.resolve = res; });

    function emitChunk(force) {
      if (ctl.finished || !ctl.last) return;
      if (ctl.paused) return; // hold the relay; resume() flushes the latest snapshot
      // v0.1.15: do not emit an empty snapshot at watch start (that used to log chunk1 at send with no text).
      if (!ctl.last.nonEmpty && !force) return;
      var now = Date.now();
      var min = stream.emitMinIntervalMs || 0;
      if (!force && now - ctl.lastEmitAt < min) {
        if (ctl.trailing == null) ctl.trailing = win.setTimeout(function () { ctl.trailing = null; emitChunk(false); }, min - (now - ctl.lastEmitAt));
        return;
      }
      if (ctl.last.signature === ctl.lastSig && !force) return;
      ctl.lastSig = ctl.last.signature; ctl.lastEmitAt = now;
      emit({ kind: 'chunk', seq: ++ctl.seq, text: ctl.last.text, files: ctl.last.files });
    }

    function finish(status) {
      if (ctl.finished) return;
      var s = ctl.last || { text: '', files: [] };
      cleanup();
      var evt = { kind: 'done', status: status, text: s.text, files: s.files, blocks: [] };
      try { evt.blocks = I.readBlocks(win, doc, instr, ctl.baseline); } catch (e) { evt.blocks = []; }
      function out() {
        // v0.1.17: one shared envelope parser for every provider (text + chips). Per-provider
        // code only collected the reply text and any download chips.
        try { if (I.parseEnvelope) evt.envelope = I.parseEnvelope(evt.text || s.text || '', evt.assets || []); } catch (e) {}
        if (ctl.paused) { ctl.pendingFinal = evt; ctl.finished = true; }
        else { emit({ kind: 'chunk', seq: ++ctl.seq, text: s.text, files: s.files }); emit(evt); }
        result.resolve({ ok: true, status: status, text: s.text });
      }
      // v0.1.12: files the AI made and showed as download chips (instr.steps.files.generated). Read after the reply is
      // done, before the done event, so the editor can stage them with the code blocks. Best effort, time-boxed.
      var gen = steps.files && steps.files.generated;
      if (status === 'complete' && gen && I.collectAssets) {
        var cap = (gen.timeoutMs || 25000) + 5000, settled = false;
        var settle = function (r) {
          if (settled) return; settled = true;
          r = r || { assets: [], missed: [], tags: 0 };
          evt.assets = r.assets || [];
          if ((r.missed && r.missed.length) || r.tags || (r.seen && r.seen.length && !(r.assets && r.assets.length))) evt.assetsMissed = { names: (r.missed || []).slice(0, 12).map(function (m) { return { name: String(m.name).slice(0, 120), why: String(m.why).slice(0, 20) }; }), tags: r.tags | 0, seen: (r.seen || []).slice(0, 16) };
          if (evt.assets.length || evt.assetsMissed) emit({ kind: 'step', step: 'assets', ok: evt.assets.length > 0, detail: { got: evt.assets.length, missed: (r.missed || []).length, tags: r.tags | 0 } });
          out();
        };
        var tm = win.setTimeout(function () { settle(null); }, cap);
        I.collectAssets(win, doc, instr, ctl.baseline, { ensureHook: hooks.ensureHook }).then(function (r) { win.clearTimeout(tm); settle(r); }, function () { win.clearTimeout(tm); settle(null); });
        return;
      }
      out();
    }

    function evaluate() {
      if (ctl.finished) return;
      var st = I.readState(win, doc, instr, ctl.baseline, elementMap);
      ctl.last = st;
      if (st.present.stop) ctl.sawStop = true;
      if (st.newMessage) { ctl.sawMessage = true; if (ctl.grace != null) { win.clearTimeout(ctl.grace); ctl.grace = null; } }
      if (!ctl.started && (st.newMessage || st.present.stop)) {
        ctl.started = true;
        emit({ kind: 'step', step: 'stream', ok: true, detail: { started: true } });
      }
      // generation began (stop button seen) and has ended, but no assistant message was ever found: the reply selector is probably stale
      if (ctl.sawStop && !ctl.sawMessage && !st.present.stop && ctl.grace == null) {
        ctl.grace = later(function () { if (!ctl.sawMessage && !tryRecover('no_reply')) fail('stream', 'no_reply'); }, stream.noReplyGraceMs || 8000);
      }
      if (uploads && !st.error && !ctl.limitBefore) {                                   // the notice (not a reply) appeared after this send
        var lim = null; try { lim = I.detectLimit(win, doc, st.newMessage ? st.text : '', instr, job.prompt); } catch (e) { lim = null; }
        if (lim) return fail('stream', lim.code, lim);
      }
      if (st.error) return fail('stream', st.error);
      emitChunk(false);
      if (ctl.stopRequested && ctl.started && !st.present.stop) return finish('stopped');
      ctl.detector.update(st);
    }

    // v0.1.15: if a reply is already in the chat (selectors missed it during the stream, or the editor
    // was reloaded), pick it up instead of failing. Same harvest path as a normal completion.
    function tryRecover(how) {
      if (ctl.finished) return false;
      evaluate();
      if (!(ctl.sawMessage || (ctl.last && ctl.last.nonEmpty))) return false;
      if (!ctl.started) {
        ctl.started = true;
        emit({ kind: 'step', step: 'stream', ok: true, detail: { started: true, recovered: true, how: how } });
      } else emit({ kind: 'step', step: 'stream', ok: true, detail: { recovered: true, how: how } });
      emitChunk(true);
      if (ctl.last && ctl.last.nonEmpty && !ctl.last.present.stop) {
        later(function () {
          if (!ctl.finished && ctl.last && ctl.last.nonEmpty && !ctl.last.present.stop) finish('complete');
        }, stream.recoverStableMs || 1500);
      }
      return true;
    }

    function startWatching() {
      ctl.startedAt = Date.now();
      ctl.detector = new D.DoneDetector(stream.done, {
        onDone: function () { finish(ctl.stopRequested ? 'stopped' : 'complete'); },
        setTimeout: function (f, ms) { return win.setTimeout(f, ms); },
        clearTimeout: function (t) { return win.clearTimeout(t); }
      });
      ctl.observer = new win.MutationObserver(function () { evaluate(); });
      ctl.observer.observe(doc.documentElement, { childList: true, subtree: true, characterData: true, attributes: true });
      // Shadow-root mutations are invisible to the document observer; a slow poll still picks the reply up.
      ctl.poll = win.setInterval(function () { if (!ctl.finished) evaluate(); }, stream.pollMs || 1000);
      later(function () { if (!ctl.sawStop && !ctl.sawMessage && !tryRecover('no_stream')) fail('stream', 'no_stream'); }, stream.startTimeoutMs || 60000);
      later(function () { if (!tryRecover('done_timeout')) fail('stream', 'done_timeout'); }, stream.maxDurationMs || 900000);
      evaluate();
    }

    (async function main() {
      try {
        var t0 = Date.now();
        if (steps.loggedOut && I.resolve(doc, steps.loggedOut.selectors).el && (steps.loggedOut.strict || !I.resolve(doc, steps.prompt.selectors).el)) {
          throw I.StepError('prompt', 'not_logged_in');
        }
        var order = instr.flow || ['text', 'attach', 'send'];
        // v0.1.6: start from a fresh, empty conversation (sites whose instructions list "newChat" first).
        // v0.1.12: a follow-up (job.followUp) continues the SAME conversation, so New chat is skipped.
        if (job.followUp) emit({ kind: 'step', step: 'followUp', ok: true, detail: { kept: true } });
        else if (order.indexOf('newChat') !== -1 && steps.newChat) {
          var nc = steps.newChat, home = false;
          try { home = !!nc.homePath && new RegExp(nc.homePath).test(win.location.pathname); } catch (e) {}
          var empty = function () { return I.countMessages(doc, instr) === 0; };
          var how2 = 'already';
          if (!home || !empty()) {
            var nb = I.resolve(doc, nc.selectors);
            if (!nb.el) how2 = 'no_button';
            else {
              I.safeClick(nb.el, guard, 'newChat');
              try { await I.waitUntil(win, doc, empty, { timeoutMs: nc.timeoutMs || 8000, step: 'newChat', signal: ac.signal }); how2 = 'clicked'; }
              catch (e) { if (e.code === 'aborted') throw e; how2 = 'not_empty'; }
            }
          }
          emit({ kind: 'step', step: 'newChat', ok: how2 === 'already' || how2 === 'clicked', detail: { strategy: how2 } });
        }
        var p = await I.waitFor(win, doc, steps.prompt.selectors, { timeoutMs: steps.prompt.timeoutMs || 10000, step: 'prompt', signal: ac.signal });
        emit({ kind: 'step', step: 'prompt', ok: true, detail: { selectorIndex: p.index, ms: Date.now() - t0 } });
        var promptEl = p.el;
        for (var i = 0; i < order.length; i++) {
          if (ac.signal.aborted) throw I.StepError('run', 'aborted');
          var op = order[i];
          if (op === 'newChat') continue; // done above, before the prompt box was looked up
          if (op === 'text') {
            var how = I.setText(win, promptEl, job.prompt, steps.prompt.setText, steps.prompt.clearFirst);
            emit({ kind: 'step', step: 'text', ok: true, detail: { strategy: how } });
          } else if (op === 'attach') {
            // The screenshot first, then any page source files, all in one upload (same message).
            var list = (job.file ? [job.file] : []).concat(Array.isArray(job.files) ? job.files : []);
            if (!list.length) continue;
            var fileObjs = list.map(function (f) { return I.fileFromDataUrl(win, f); });
            var a = null;
            try {
              a = await I.attachFile(win, doc, steps.attach, promptEl, fileObjs.length === 1 ? fileObjs[0] : fileObjs, ac.signal, guard, { ensureHook: hooks.ensureHook });
            } catch (ae) {
              // v0.1.9: no upload strategy worked. If the instructions allow it, send the text files inside the message
              // (no screenshot) and say so, instead of failing the whole request.
              var fb = steps.attach.inlineFallback;
              var recoverable = ae && (ae.code === 'attach_not_confirmed' || ae.code === 'attach_failed' || ae.code === 'selector_not_found');
              var inl = (fb && recoverable) ? I.inlineFilesText(win, job.files || [], fb) : null;
              if (!inl || !inl.used) { if (ae) ae.trace = ae.trace || null; throw ae; }
              I.setText(win, promptEl, job.prompt + inl.text, steps.prompt.setText, true);
              ctl.inline = true;
              emit({ kind: 'step', step: 'attach_inline', ok: true, detail: { files: inl.used, skipped: inl.skipped, bytes: inl.bytes, trace: (ae.trace || []).slice(0, 8) } });
              continue;
            }
            a.count = list.length; a.pageFiles = list.length - (job.file ? 1 : 0); a.shot = !!job.file;
            emit({ kind: 'step', step: 'attach', ok: true, detail: a });
          } else if (op === 'send') {
            ctl.baseline = I.countMessages(doc, instr);
            try { ctl.limitBefore = !!(uploads && I.detectLimit(win, doc, '', instr, job.prompt)); } catch (e) { ctl.limitBefore = false; }   // a notice left from an earlier try
            var s = await I.clickSend(win, doc, steps.send, promptEl, ac.signal, guard);
            ctl.sent = true;
            emit({ kind: 'step', step: 'send', ok: true, detail: ctl.inline ? Object.assign({}, s, { inline: true }) : s });
          }
        }
        startWatching();
      } catch (e) {
        if (e && e.code === 'aborted') { cleanup(); result.resolve({ ok: false, code: 'aborted' }); return; }
        fail((e && e.step) || 'run', (e && e.code) || 'unknown', undefined, e && e.trace);
      }
    })();

    return {
      promise: result.promise,
      pause: function () { ctl.paused = true; emit({ kind: 'status', state: 'paused' }); },
      resume: function () {
        if (!ctl.paused) return;
        ctl.paused = false;
        emit({ kind: 'status', state: 'resumed' });
        if (ctl.pendingFinal) {
          var f = ctl.pendingFinal; ctl.pendingFinal = null;
          emit({ kind: 'chunk', seq: ++ctl.seq, text: f.text, files: f.files }); emit(f);
        } else emitChunk(true);
      },
      stop: function () {
        if (ctl.finished) return false;
        ctl.stopRequested = true;
        var r = I.resolve(doc, steps.stop.selectors, function (el) { return !I.blockedByGuard(el, guard); });
        if (r.el) { r.el.click(); emit({ kind: 'step', step: 'stop', ok: true, detail: { selectorIndex: r.index } }); evaluate(); return true; }
        if (!ctl.sent) { // nothing has gone to the chat yet: just cancel
          ac.abort(); ctl.finished = true; cleanup();
          emit({ kind: 'done', status: 'stopped', text: '', files: [], nothingSent: true });
          result.resolve({ ok: true, status: 'stopped', text: '' });
          return true;
        }
        emit({ kind: 'error', step: 'stop', code: 'selector_not_found', sent: true, fatal: false });
        return false;
      },
      abort: function () { ac.abort(); cleanup(); result.resolve({ ok: false, code: 'aborted' }); },
      openFile: function (id) {
        var el = elementMap.get(id);
        if (!el) return false;
        el.click();
        return true;
      },
      _ctl: ctl
    };
  }

  return { runJob: runJob };
});
