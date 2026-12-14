/* Editor nad contenteditable so sledovaním zmien.
   Stav editora = anotovaný text (MdTrack úseky). Všetky vstupy sa zachytia (beforeinput,
   paste, copy, IME) a premenia na úpravy živého textu; DOM sa potom prekreslí (len zmenené riadky).
   Režim 'final' zobrazuje iba živý text, režim 'suggestion' aj pridané/zmazané úseky.
   V DOM je každý zobrazený znak obyčajný text, takže pozícia kurzora = index do zobrazeného textu. */
(function (global) {
  'use strict';

  const HL = global.MdHighlight, T = global.MdTrack;

  function createEditor(el, opts) {
    opts = opts || {};
    let segs = [];              // anotovaný text
    let liveText = '';          // cache živého textu
    let mode = 'final';
    let readOnly = false;
    let epoch = 0;              // mení sa, keď aplikácia nahradí anotáciu (iný checkpoint)
    let ix = null;              // index riadkov v DOM
    let shownLines = null;
    let composing = false, compRange = null, pendingComp = false;
    let undo = [], redo = [], lastKind = null, lastEditT = 0;
    let lastSel = null;         // posledný výber v editore (živé pozície), na obnovu po návrate fokusu

    el.contentEditable = 'true';
    el.spellcheck = false;
    el.setAttribute('autocapitalize', 'off');
    el.setAttribute('autocorrect', 'off');
    el.setAttribute('role', 'textbox');
    el.setAttribute('aria-multiline', 'true');

    const sugg = () => mode === 'suggestion';

    // ---------- zobrazený text a prevody pozícií ----------
    function viewSegs() { return sugg() ? segs : (liveText ? [[0, liveText]] : []); }
    function viewLength() { return sugg() ? T.annLength(segs) : liveText.length; }
    function viewToLive(v) { return sugg() ? T.annToLive(segs, v) : v; }
    function liveToView(L, bias) { return sugg() ? T.liveToAnn(segs, L, bias || 'end') : L; }

    // ---------- DOM index a mapovanie ----------
    // index riadkov: začiatok každého riadku v zobrazenom texte (medzi riadkami je 1 znak \n, ktorý v DOM nie je)
    function index() {
      if (ix) return ix;
      const lines = [], starts = [], map = new Map();
      let acc = 0;
      for (const vl of el.children) {
        if (!vl.classList.contains('vl')) continue;
        const ns = [];
        const w = document.createTreeWalker(vl, NodeFilter.SHOW_TEXT, null);
        let n, len = 0;
        while ((n = w.nextNode())) { ns.push(n); len += n.length; }
        const info = { el: vl, start: acc, nodes: ns, len };
        lines.push(info); starts.push(acc); map.set(vl, info);
        acc += len + 1;
      }
      ix = { lines, starts, map, length: Math.max(0, acc - 1) };
      return ix;
    }

    function domToView(node, off) {
      const x = index();
      if (node === el) return off < x.lines.length ? x.lines[off].start : x.length;
      const e = node.nodeType === 1 ? node : node.parentElement;
      const vl = e && e.closest('.vl');
      const info = vl && x.map.get(vl);
      if (!info) return x.length;
      if (node.nodeType === 3) {
        let acc = info.start;
        for (const t of info.nodes) { if (t === node) return acc + Math.min(off, t.length); acc += t.length; }
      }
      const r = document.createRange();
      try { r.setStart(node, off); r.collapse(true); } catch (err) { return x.length; }
      let acc = info.start;
      for (const t of info.nodes) {
        if (r.comparePoint(t, 0) >= 0) return acc;
        acc += t.length;
      }
      return acc;
    }

    function viewToDom(v) {
      const x = index();
      if (!x.lines.length) return [el, 0];
      v = Math.max(0, Math.min(v, x.length));
      let lo = 0, hi = x.starts.length - 1;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (x.starts[mid] <= v) lo = mid; else hi = mid - 1; }
      const line = x.lines[lo];
      const local = Math.min(v - line.start, line.len);
      let acc = 0;
      for (const t of line.nodes) {
        if (local <= acc + t.length) return [t, local - acc];
        acc += t.length;
      }
      return [line.el, 0];
    }

    // ---------- šípky hore/dole: presne o jeden zobrazený riadok, so zachovaním stĺpca ----------
    let goal = null;   // {x, node, off} – cieľová vodorovná pozícia pri opakovaných šípkach

    function caretRect(node, off) {
      const r = document.createRange();
      r.setStart(node, off); r.collapse(true);
      let rect = r.getClientRects()[0];
      if (rect && (rect.height || rect.top)) return rect;
      // prázdny riadok alebo hranica: zmerať blok riadku
      const e = node.nodeType === 1 ? node : node.parentElement;
      const vl = (e && e.closest('.vl')) || el.children[off] || el.lastElementChild;
      if (!vl) return null;
      const b = vl.getBoundingClientRect();
      const lh = parseFloat(getComputedStyle(el).lineHeight) || 24;
      if (node.nodeType === 3 && off === node.length && node.length) {
        const r2 = document.createRange(); r2.setStart(node, off - 1); r2.setEnd(node, off);
        const rr = r2.getClientRects(); const last = rr[rr.length - 1];
        if (last) return { left: last.right, right: last.right, top: last.top, bottom: last.bottom, height: last.height };
      }
      return { left: b.left, right: b.left, top: b.top, bottom: b.top + lh, height: lh };
    }

    function pointToDom(x, y) {
      if (document.caretPositionFromPoint) {
        const p = document.caretPositionFromPoint(x, y);
        return p ? [p.offsetNode, p.offset] : null;
      }
      if (document.caretRangeFromPoint) {
        const r = document.caretRangeFromPoint(x, y);
        return r ? [r.startContainer, r.startOffset] : null;
      }
      return null;
    }

    function moveVertical(dir, extend) {
      const sel = window.getSelection();
      if (!sel.rangeCount) return;
      const fn = sel.focusNode, fo = sel.focusOffset;
      const rect = caretRect(fn, fo);
      if (!rect) return;
      const cs = getComputedStyle(el);
      const lh = parseFloat(cs.lineHeight) || 24;
      const er = el.getBoundingClientRect();
      const contentLeft = er.left + parseFloat(cs.paddingLeft) + 1;
      let gx = (goal && goal.node === fn && goal.off === fo) ? goal.x : rect.left;
      gx = Math.max(contentLeft, gx);
      const fromV = domToView(fn, fo);
      let y = dir < 0 ? rect.top - lh / 2 : rect.bottom + lh / 2;
      // cieľ mimo viditeľnej časti -> najprv posunúť
      if (y < er.top + 2) { const d = er.top + 2 - y + lh; el.scrollTop -= d; y += d; }
      else if (y > er.bottom - 2) { const d = y - (er.bottom - 2) + lh; el.scrollTop += d; y -= d; }
      let p = pointToDom(gx, y);
      let v = p && el.contains(p[0]) ? domToView(p[0], p[1]) : null;
      if (v === null || v === fromV) {
        // bez posunu: na prvom riadku šípka hore ide na začiatok, na poslednom šípka dole na koniec
        const first = el.firstElementChild, last = el.lastElementChild;
        if (dir < 0 && first && rect.top < first.getBoundingClientRect().top + lh / 2) v = 0;
        else if (dir > 0 && last && rect.bottom > last.getBoundingClientRect().bottom - lh / 2) v = viewLength();
        else return;
      }
      if (v === fromV) return;
      const [n, o] = viewToDom(v);
      if (extend) sel.setBaseAndExtent(sel.anchorNode, sel.anchorOffset, n, o);
      else sel.collapse(n, o);
      goal = { x: gx, node: n, off: o };
      ensureVisible();
    }

    // výber v živých pozíciách
    function getSel() {
      const s = window.getSelection();
      if (!s || !s.rangeCount || !el.contains(s.anchorNode) || !el.contains(s.focusNode)) return null;
      const va = domToView(s.anchorNode, s.anchorOffset), vf = domToView(s.focusNode, s.focusOffset);
      const a = viewToLive(va), f = viewToLive(vf);
      return { start: Math.min(a, f), end: Math.max(a, f), anchor: a, focus: f, vStart: Math.min(va, vf), vEnd: Math.max(va, vf) };
    }

    function setViewSel(va, vf) {
      if (vf === undefined) vf = va;
      const [n1, o1] = viewToDom(va), [n2, o2] = viewToDom(vf);
      try { window.getSelection().setBaseAndExtent(n1, o1, n2, o2); } catch (e) { /* ignorovať */ }
    }

    // ---------- vykreslenie ----------
    const tpl = document.createElement('template');
    function patchLines(lines) {
      const old = shownLines;
      if (!old || el.childNodes.length !== old.length) {
        el.innerHTML = lines.join('');
        shownLines = lines;
        return;
      }
      const max = Math.min(old.length, lines.length);
      let p = 0;
      while (p < max && old[p] === lines[p]) p++;
      let q = 0;
      while (q < max - p && old[old.length - 1 - q] === lines[lines.length - 1 - q]) q++;
      for (let i = old.length - q - 1; i >= p; i--) el.removeChild(el.childNodes[i]);
      if (lines.length - q > p) {
        tpl.innerHTML = lines.slice(p, lines.length - q).join('');
        el.insertBefore(tpl.content, el.childNodes[p] || null);
      }
      shownLines = lines;
    }

    // caret: {live, bias} alebo {va, vf} (zobrazené pozície)
    function render(caret) {
      const st = el.scrollTop;
      patchLines(HL.editorLines(viewSegs()));
      ix = null;
      el.scrollTop = st;
      if (caret && document.activeElement === el) {
        if (caret.va !== undefined) setViewSel(caret.va, caret.vf);
        else {
          const v = liveToView(caret.live, caret.bias);
          setViewSel(caret.liveAnchor !== undefined ? liveToView(caret.liveAnchor, 'start') : v, v);
        }
      }
      if (opts.onRender) opts.onRender(T.stats(segs));
    }

    function ensureVisible() {
      const s = window.getSelection();
      if (!s.rangeCount) return;
      let rect = s.getRangeAt(0).getBoundingClientRect();
      if (!rect || (!rect.height && !rect.top)) {
        const n = s.focusNode && (s.focusNode.nodeType === 1 ? s.focusNode : s.focusNode.parentElement);
        if (!n || n === el) return;
        rect = n.getBoundingClientRect();
      }
      const er = el.getBoundingClientRect();
      if (rect.bottom > er.bottom - 24) el.scrollTop += rect.bottom - er.bottom + 60;
      else if (rect.top < er.top + 8) el.scrollTop -= er.top - rect.top + 60;
    }

    // ---------- úpravy (v živých pozíciách) ----------
    function snapshot(caretLive) { return { segs, epoch, live: liveText, caret: caretLive }; }

    function commitSegs(next) {
      segs = next;
      liveText = T.live(segs);
    }

    // nahradí živý rozsah [L1, L2) textom s; caretBias: kam dať kurzor voči zmazanému úseku
    // at = presná zobrazená pozícia vloženia (režim suggestion, bez výberu): text sa vloží tam, kde stojí kurzor
    function edit(L1, L2, s, kind, caretBias, at) {
      if (readOnly) return;
      if (L1 === L2 && !s) { render({ live: L1, bias: caretBias || 'end' }); return; }
      const now = Date.now();
      const boundary = kind === 'type' && /^\s+$/.test(s);
      if (kind !== lastKind || now - lastEditT > 1200 || kind === 'paste' || kind === 'cut' || boundary) {
        undo.push(snapshot(L2));
        if (undo.length > 2000) undo.shift();
      }
      redo.length = 0;
      lastKind = kind; lastEditT = now;
      let next = segs;
      if (at !== undefined && sugg() && L1 === L2 && s) {
        commitSegs(T.insertAnn(next, at, s));
        render({ va: at + s.length });
      } else {
        if (L2 > L1) next = T.deleteLive(next, L1, L2);
        if (s) next = T.insertLive(next, L1, s);
        commitSegs(next);
        render({ live: L1 + s.length, bias: s ? 'start' : (caretBias || 'start') });
      }
      ensureVisible();
      if (opts.onChange) opts.onChange(liveText);
    }

    // obnova stavu zo zásobníka späť/znova
    function restoreState(st) {
      if (st.epoch === epoch) commitSegs(st.segs);
      else {
        // anotácia patrí inému checkpointu -> previesť ako úpravu živého textu
        const a = liveText, b = st.live;
        let p = 0; const m = Math.min(a.length, b.length);
        while (p < m && a.charCodeAt(p) === b.charCodeAt(p)) p++;
        let q = 0;
        while (q < m - p && a.charCodeAt(a.length - 1 - q) === b.charCodeAt(b.length - 1 - q)) q++;
        let next = T.deleteLive(segs, p, a.length - q);
        next = T.insertLive(next, p, b.slice(p, b.length - q));
        commitSegs(next);
      }
      lastKind = null;
      render({ live: st.caret, bias: 'start' });
      ensureVisible();
      if (opts.onChange) opts.onChange(liveText);
    }

    function doUndo() {
      if (readOnly || !undo.length) return;
      const s = getSel();
      redo.push(snapshot(s ? s.focus : 0));
      restoreState(undo.pop());
    }
    function doRedo() {
      if (readOnly || !redo.length) return;
      const s = getSel();
      undo.push(snapshot(s ? s.focus : 0));
      restoreState(redo.pop());
    }

    function prevPos(a, type) {
      const text = liveText;
      if (a <= 0) return 0;
      if (/Line/.test(type)) {
        const ls = text.lastIndexOf('\n', a - 1) + 1;
        return ls === a ? a - 1 : ls;
      }
      if (/Word/.test(type)) {
        const m = text.slice(Math.max(0, a - 200), a).match(/(?:[^\S\n]*[\p{L}\p{N}_]+|[^\S\n]*[^\s\p{L}\p{N}_]+|\s)$/u);
        return a - (m ? m[0].length : 1);
      }
      const c = text.charCodeAt(a - 1);
      return (c >= 0xdc00 && c <= 0xdfff && a >= 2) ? a - 2 : a - 1;
    }

    function nextPos(b, type) {
      const text = liveText, n = text.length;
      if (b >= n) return n;
      if (/Line/.test(type)) {
        const le = text.indexOf('\n', b);
        return le === -1 ? n : (le === b ? b + 1 : le);
      }
      if (/Word/.test(type)) {
        const m = text.slice(b, b + 200).match(/^(?:[\p{L}\p{N}_]+[^\S\n]*|[^\s\p{L}\p{N}_]+[^\S\n]*|\s)/u);
        return b + (m ? m[0].length : 1);
      }
      const c = text.charCodeAt(b);
      return (c >= 0xd800 && c <= 0xdbff) ? b + 2 : b + 1;
    }

    // Enter: pokračovanie zoznamu / citátu
    function newline(a, b, at) {
      const text = liveText;
      const ls = text.lastIndexOf('\n', a - 1) + 1;
      const line = text.slice(ls, a);
      const m = line.match(/^(\s*)(?:([-*+])|(\d{1,9})([.)]))(\s+)(\[[ xX]\]\s+)?/) || line.match(/^(\s*>\s?)+/);
      if (m && a === b) {
        const restEmpty = !/^[^\n]/.test(text.slice(a, a + 1));
        if (line.length === m[0].length && restEmpty) { edit(ls, a, '', 'enter'); return; }
        let prefix;
        if (m[2] || m[3]) prefix = m[1] + (m[3] ? (Number(m[3]) + 1) + m[4] : m[2]) + m[5] + (m[6] ? '[ ] ' : '');
        else prefix = m[0];
        edit(a, b, '\n' + prefix, 'enter', undefined, at);
        return;
      }
      edit(a, b, '\n', 'enter', undefined, at);
    }

    function wrapSel(mark) {
      const s = getSel();
      if (!s || readOnly) return;
      const inner = liveText.slice(s.start, s.end);
      edit(s.start, s.end, mark + inner + mark, 'format');
      if (inner) render({ liveAnchor: s.start + mark.length, live: s.start + mark.length + inner.length, bias: 'start' });
    }

    // cieľový rozsah udalosti v živých pozíciách
    function targetRange(e) {
      const rs = e.getTargetRanges ? e.getTargetRanges() : [];
      if (rs.length) {
        const r = rs[0];
        const va = domToView(r.startContainer, r.startOffset), vb = domToView(r.endContainer, r.endOffset);
        let a = viewToLive(va), b = viewToLive(vb);
        if (a > b) [a, b] = [b, a];
        return [a, b, va === vb ? va : undefined];
      }
      const s = getSel();
      if (!s) return [liveText.length, liveText.length, undefined];
      return [s.start, s.end, s.vStart === s.vEnd ? s.vStart : undefined];
    }

    const norm = (s) => (s || '').replace(/\r\n?/g, '\n');

    el.addEventListener('beforeinput', (e) => {
      const t = e.inputType;
      if (t.includes('Composition')) return;        // IME rieši compositionend
      e.preventDefault();
      if (readOnly) return;
      if (t === 'historyUndo') return doUndo();
      if (t === 'historyRedo') return doRedo();
      let [a, b, at] = targetRange(e);
      if (t === 'insertText' || t === 'insertReplacementText') {
        const d = e.data != null ? e.data : (e.dataTransfer ? e.dataTransfer.getData('text/plain') : '');
        edit(a, b, norm(d), 'type', undefined, at);
      } else if (t === 'insertLineBreak' || t === 'insertParagraph') {
        newline(a, b, at);
      } else if (t === 'insertFromPaste' || t === 'insertFromYank') {
        const d = e.dataTransfer ? e.dataTransfer.getData('text/plain') : (e.data || '');
        if (d) edit(a, b, norm(d), 'paste', undefined, at);
      } else if (t.startsWith('delete') && t !== 'deleteByDrag' && t !== 'deleteByCut') {
        const backward = /Backward/.test(t);
        if (a === b) { if (backward) a = prevPos(a, t); else b = nextPos(b, t); }
        if (a !== b) edit(a, b, '', 'del', backward ? 'start' : 'end');
        else render({ live: a, bias: backward ? 'start' : 'end' });
      }
    });

    el.addEventListener('paste', (e) => {
      e.preventDefault();
      if (readOnly) return;
      const s = getSel();
      if (!s) return;
      const d = norm(e.clipboardData.getData('text/plain'));
      if (d) edit(s.start, s.end, d, 'paste', undefined, s.vStart === s.vEnd ? s.vStart : undefined);
    });

    // kopíruje sa to, čo je vybraté na obrazovke – v režime Suggestion vrátane preškrtnutého textu
    function selectedText(s) {
      return sugg() ? T.annSlice(segs, s.vStart, s.vEnd) : liveText.slice(s.start, s.end);
    }

    el.addEventListener('copy', (e) => {
      const s = getSel();
      if (!s) return;
      e.preventDefault();
      e.clipboardData.setData('text/plain', selectedText(s));
    });

    el.addEventListener('cut', (e) => {
      const s = getSel();
      if (!s) return;
      e.preventDefault();
      e.clipboardData.setData('text/plain', selectedText(s));
      if (s.start !== s.end) edit(s.start, s.end, '', 'cut');
    });

    el.addEventListener('drop', (e) => {
      if (!e.dataTransfer || !e.dataTransfer.files.length) e.preventDefault();
    });

    el.addEventListener('keydown', (e) => {
      const mod = e.metaKey || e.ctrlKey;
      const k = e.key.toLowerCase();
      if (mod && !e.altKey && k === 'z') { e.preventDefault(); if (e.shiftKey) doRedo(); else doUndo(); }
      else if (mod && !e.altKey && k === 'y') { e.preventDefault(); doRedo(); }
      else if (mod && !e.altKey && !e.shiftKey && k === 'b') { e.preventDefault(); wrapSel('**'); }
      else if (mod && !e.altKey && !e.shiftKey && k === 'i') { e.preventDefault(); wrapSel('*'); }
      else if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        moveVertical(e.key === 'ArrowUp' ? -1 : 1, e.shiftKey);
      }
      else if ((e.metaKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) || (e.ctrlKey && (e.key === 'Home' || e.key === 'End'))) {
        e.preventDefault();
        const toEnd = e.key === 'ArrowDown' || e.key === 'End';
        const s = getSel();
        const target = toEnd ? viewLength() : 0;
        setViewSel(e.shiftKey && s ? domToView(window.getSelection().anchorNode, window.getSelection().anchorOffset) : target, target);
        el.scrollTop = toEnd ? el.scrollHeight : 0;
      }
      else if (e.key === 'Tab' && !mod && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        const s = getSel();
        if (s && !readOnly) edit(s.start, s.end, '  ', 'type', undefined, s.vStart === s.vEnd ? s.vStart : undefined);
      }
    });

    el.addEventListener('compositionstart', () => {
      composing = true;
      const s = getSel();
      compRange = s ? [s.start, s.end, s.vStart === s.vEnd ? s.vStart : undefined] : [liveText.length, liveText.length];
    });
    el.addEventListener('compositionend', (e) => {
      const data = e.data || '';
      const [a, b, at] = compRange || [liveText.length, liveText.length];
      pendingComp = true;
      setTimeout(() => {
        composing = false; pendingComp = false;
        shownLines = null;   // DOM zmenil prehliadač, prekresliť celé
        if (readOnly) { render(); return; }
        edit(a, b, data, 'type', undefined, at);
      }, 0);
    });

    // poistka: ak prehliadač zmenil DOM bez beforeinput, obnoviť DOM z modelu
    el.addEventListener('input', () => {
      if (composing || pendingComp) return;
      shownLines = null; ix = null;
      render({ live: liveText.length, bias: 'end' });
    });

    document.addEventListener('selectionchange', () => {
      if (document.activeElement !== el) return;
      const s = getSel();
      if (!s) return;
      lastSel = { anchor: s.anchor, focus: s.focus };
      if (opts.onCaret) opts.onCaret(s, liveText);
    });

    // aktuálny výber, alebo naposledy známy, ak je fokus mimo editora
    function knownSel() {
      const s = document.activeElement === el ? getSel() : null;
      if (s) return { anchor: s.anchor, focus: s.focus };
      if (lastSel) return { anchor: Math.min(lastSel.anchor, liveText.length), focus: Math.min(lastSel.focus, liveText.length) };
      return null;
    }

    render();

    return {
      getText: () => liveText,
      getSegs: () => segs,
      // nahradí anotáciu (napr. nový checkpoint); kurzor sa zachová v živých pozíciách
      setSegs(next, opt) {
        opt = opt || {};
        const s = knownSel();
        commitSegs(T.norm(next));
        epoch++;
        if (opt.resetUndo) { undo = []; redo = []; lastKind = null; }
        if (opt.caret !== undefined) lastSel = { anchor: opt.caret, focus: opt.caret };
        else if (s) lastSel = { anchor: Math.min(s.anchor, liveText.length), focus: Math.min(s.focus, liveText.length) };
        render(lastSel ? { liveAnchor: lastSel.anchor, live: lastSel.focus, bias: 'end' } : undefined);
      },
      setMode(m) {
        const s = knownSel();
        mode = m;
        shownLines = null;
        render(s ? { liveAnchor: s.anchor, live: s.focus, bias: 'end' } : undefined);
      },
      setReadOnly(r) {
        readOnly = r;
        el.tabIndex = 0;      // aj v móde View sa dá fokusovať (označovanie, kopírovanie, Esc)
        el.contentEditable = r ? 'false' : 'true';
        el.classList.toggle('readonly', r);
      },
      focus(caret) {
        const s = knownSel();
        el.focus({ preventScroll: true });
        if (caret !== undefined) render({ live: caret, bias: 'end' });
        else if (s) {
          setViewSel(liveToView(s.anchor, 'end'), liveToView(s.focus, 'end'));
          ensureVisible();
        }
      },
      selection: getSel,
      knownSel,
      undo: doUndo,
      redo: doRedo,
      stats: () => T.stats(segs),
    };
  }

  global.MdEditor = { createEditor };
})(window);
